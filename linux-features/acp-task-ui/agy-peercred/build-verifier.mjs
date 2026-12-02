// Build helper for the production kernel peer verifier.
//
// Compiles agy-peercred/verify.c (production binary: verifies the host-pinned Bubblewrap executable
// as the ancestor executable and /agy-connect.sock as the socket name)
// into the staged feature directory. Main's stage step runs this before
// packaging; the helper never compiles from peer-supplied input.
//
// Usage: node agy-peercred/build-verifier.mjs <outputPath>
// The stage hook passes the staged binary path
// (.codex-linux/features/acp-task-ui/agy-peercred-verify, mode 0555).
// An updater rebuild reuses the verifier carried from the installed app;
// fresh source builds compile it. Neither route needs interactive input.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(featureDir, 'verify.c');
if (!fs.existsSync(source)) throw Error('verifier source missing');

const output = process.argv[2];
if (typeof output !== 'string' || !path.isAbsolute(output) || path.normalize(output) !== output)
  throw Error('verifier output path is required');
const resolved = output;
fs.mkdirSync(path.dirname(resolved), { recursive: true });
const prebuilt = path.join(featureDir, 'prebuilt', 'agy-peercred-verify');
const architectures = { x64: 62, x86_64: 62, amd64: 62, arm64: 183, aarch64: 183 };
const targets = [process.env.ARCH, process.env.TARGET_ARCH].filter(value => typeof value === 'string' && value.trim() !== '')
  .map(value => value.trim());
if (!targets.length) targets.push(process.arch);
const machines = targets.map(target => Object.hasOwn(architectures, target) ? architectures[target] : undefined);
if (machines.some(value => !value)) throw Error('verifier target architecture is unsupported');
if (new Set(machines).size !== 1) throw Error('ARCH and TARGET_ARCH disagree on the verifier target');
const machine = machines[0];
// Honor the selected compiler for cross builds. `CC` may carry arguments
// (for example `ccache /usr/bin/aarch64-linux-gnu-gcc`); `CROSS_COMPILE`
// is the prefix form. A verified prebuilt for the target architecture
// (checked below) remains preferred when supplied, so an updater can carry
// the verifier without a toolchain.
const compilerCommand = (typeof process.env.CC === 'string' && process.env.CC.trim() !== '')
  ? process.env.CC.trim()
  : (typeof process.env.CROSS_COMPILE === 'string' && process.env.CROSS_COMPILE.trim() !== '')
    ? `${process.env.CROSS_COMPILE.trim()}cc`
    : 'cc';
const compilerParts = compilerCommand.split(/\s+/);
const compilerExe = compilerParts[0];
const compilerPrefix = compilerParts.slice(1);
function validateExecutable(bytes) {
  if (bytes.length < 64 || bytes.length > 16 * 1024 * 1024 ||
      !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
      bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== machine)
    throw Error('verifier binary has an invalid ELF architecture');
}
let prebuiltInfo;
try { prebuiltInfo = fs.lstatSync(prebuilt); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
if (prebuiltInfo) {
  if (!prebuiltInfo.isFile() || prebuiltInfo.isSymbolicLink() || prebuiltInfo.nlink !== 1 ||
      (prebuiltInfo.uid !== 0 && prebuiltInfo.uid !== process.getuid()) ||
      (prebuiltInfo.mode & 0o7022) !== 0 || (prebuiltInfo.mode & 0o111) === 0 ||
      fs.realpathSync(prebuilt) !== prebuilt)
    throw Error('prebuilt verifier is unsafe');
  const fd = fs.openSync(prebuilt, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (before.dev !== prebuiltInfo.dev || before.ino !== prebuiltInfo.ino ||
        before.mode !== prebuiltInfo.mode || before.uid !== prebuiltInfo.uid ||
        before.nlink !== prebuiltInfo.nlink || before.size > 16 * 1024 * 1024)
      throw Error('prebuilt verifier changed');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw Error('prebuilt verifier changed');
      offset += count;
    }
    const after = fs.fstatSync(fd), named = fs.lstatSync(prebuilt);
    if ([after, named].some(info => info.dev !== before.dev || info.ino !== before.ino ||
        info.size !== before.size || info.mtimeMs !== before.mtimeMs || info.ctimeMs !== before.ctimeMs))
      throw Error('prebuilt verifier changed');
    validateExecutable(bytes);
    fs.writeFileSync(resolved, bytes, { flag: 'wx', mode: 0o555 });
  } finally { fs.closeSync(fd); }
} else {
  const probe = spawnSync(compilerExe, [...compilerPrefix, '--version'], { encoding: 'utf8' });
  if (probe.error?.code === 'ENOENT') throw Error(`verifier toolchain unavailable: ${compilerExe} not found`);
  const result = spawnSync(compilerExe, [...compilerPrefix, '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', source, '-o', resolved],
    { encoding: 'utf8' });
  if (result.status !== 0) throw Error(`verifier build failed: ${result.stderr}`);
  validateExecutable(fs.readFileSync(resolved));
}
try { fs.chmodSync(resolved, 0o555); } catch (error) { throw Error(`verifier chmod failed: ${error.message}`); }
const stat = fs.lstatSync(resolved);
if (!stat.isFile() || stat.isSymbolicLink()) throw Error('verifier build produced unsafe output');
process.stdout.write(`${resolved}\n`);
