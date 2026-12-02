"use strict";
// Opt-in, provider-free integration with signed Desktop code and real CLIs.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { applyLinuxRemoteMobileAppServerRemoteControlPatch, hasLinuxRemoteMobileLocalAppServerRemoteControlPatch } = require("./patch.js");
const fixture = process.env.CODEX_STRUCTURED_USER_DECISIONS_NATIVE_FIXTURE;

function digest(file) {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024), fd = fs.openSync(file, "r");
  try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count)); }
  finally { fs.closeSync(fd); }
  return hash.digest("hex");
}
function functionAt(source, anchor) {
  const at = source.indexOf(anchor);
  assert(at >= 0 && source.indexOf(anchor, at + 1) < 0, `Ambiguous signed anchor: ${anchor}`);
  let start = source.lastIndexOf("function ", at);
  if (source.slice(start - 6, start) === "async ") start -= 6;
  const ends = ["}function ", "}async function ", "}var ", "}const ", "}exports."].map(marker => source.indexOf(marker, at)).filter(i => i >= 0);
  assert(start >= 0 && ends.length > 0);
  return source.slice(start, Math.min(...ends) + 1);
}

test("Remote Control startup arguments interoperate with signed Desktop policy reader and real CLIs", {
  skip: !fixture, timeout: 120000,
}, async () => {
  const inputs = JSON.parse(fs.readFileSync(fixture, "utf8"));
  for (const name of ["candidate", "upstream", "asar"]) assert.equal(digest(inputs[name].path), inputs[name].sha256);
  const asar = require(inputs.asarTool);
  const owners = asar.listPackage(inputs.asar.path).filter(file => file.startsWith("/.vite/build/") && file.endsWith(".js"))
    .map(file => ({ file: file.slice(1), source: asar.extractFile(inputs.asar.path, file.slice(1)).toString() }))
    .filter(({ source }) => source.includes("--print-startup-config") && source.includes("features.code_mode_host=true"));
  assert.equal(owners.length, 1);
  const { file, source } = owners[0], packagedInput = hasLinuxRemoteMobileLocalAppServerRemoteControlPatch(source);
  if (inputs.requirePatched) assert(packagedInput, "The package must already contain the complete startup repair");
  const patched = packagedInput ? source : applyLinuxRemoteMobileAppServerRemoteControlPatch(source);
  assert(hasLinuxRemoteMobileLocalAppServerRemoteControlPatch(patched));
  const producerText = functionAt(patched, "return process.platform===`linux`?codexLinuxRemoteMobileLocalAppServerArgs(");
  const baseName = producerText.match(/codexLinuxRemoteMobileLocalAppServerArgs\(([\w$]+),/)[1];
  const mappingName = producerText.match(/let [\w$]+=([\w$]+)\.flatMap/)[1];
  const consumer = patched.match(/args:(\[\.\.\.codexLinuxStartupCommandAppServerArgs\((?<launch>[\w$]+)\.args,(?<options>[\w$]+)\.startupCommand\),\.\.\.\k<options>\.startupCommand\?\.args\?\?\[\],[\s\S]{0,500}?\]),env:/);
  assert(consumer, "Signed argument consumer changed");
  const configName = consumer[1].match(/\.\.\.([\w$]+)\.flatMap/)[1];
  const windowsName = consumer[1].match(/\.\.\.([\w$]+)\?/)[1];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-startup-"));
  try {
    // Load the signed Rspack schema module without starting the app entry or
    // allowing its runtime to load external modules.
    const readerText = functionAt(source, "JSON.parse(i.stdout)");
    const schemaName = readerText.match(/let [\w$]+=([\w$]+)\.object\(\{error:/)[1];
    const readerIndex = source.indexOf(readerText);
    const bindings = [...source.slice(Math.max(0, readerIndex - 4096), readerIndex)
      .matchAll(new RegExp(`(?:^|[,;])${schemaName}=([\\w$]+)\\((\\d+)\\)`, "g"))];
    assert(bindings.length > 0, "Signed schema module binding changed");
    const schemaModule = Number(bindings.at(-1)[2]);
    const bootstrap = asar.extractFile(inputs.asar.path, ".vite/build/early-bootstrap.js").toString();
    const entry = /var ([\w$]+)=([\w$]+)\((\d+)\);module\.exports=\1\}\)\(\);/g;
    assert.equal([...bootstrap.matchAll(entry)].length, 1, "Signed Rspack bootstrap changed");
    const signedModule = { exports: {} };
    vm.runInNewContext(bootstrap.replace(entry, (_match, _value, loader) => `module.exports=${loader}})();`), {
      module: signedModule, exports: signedModule.exports,
      require: () => { throw new Error("Unexpected external dependency"); },
      __dirname: root, __filename: path.join(root, "early-bootstrap.js"),
      process, Buffer, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder, structuredClone,
    }, { timeout: 10000 });
    const schemas = signedModule.exports(schemaModule);
    const transportName = readerText.match(/await ([\w$]+)\([\w$]+\.signOut\?/)[1];
    const errorName = readerText.match(/throw new ([\w$]+)\(["'`]protocol["'`]/)[1];
    const read = result => vm.runInNewContext(`(${readerText})`, {
      [schemaName]: schemas, [transportName]: async () => result,
      [errorName]: class extends Error { constructor(reason) { super(reason); this.reason = reason; } },
    })({}, {});
    const startupArgs = ["--print-startup-config", "--startup-client-info", JSON.stringify({ name: "codex_desktop", title: "Codex Desktop", version: "26.1029.61003" })];
    let cases = 0;
    for (const mode of ["native", "proxy"]) {
      const process = { platform: "linux", env: { CODEX_REMOTE_CONTROL_APP_SERVER_MODE: mode,
        CODEX_REMOTE_CONTROL_APP_SERVER_PROXY_SOCKET: "%h/.codex/control.sock", HOME: root } };
      const helperContext = { process };
      const native = vm.runInNewContext(`(${functionAt(patched, "function codexLinuxRemoteMobileLocalAppServerArgs(")})`, helperContext);
      const startup = vm.runInNewContext(`(${functionAt(patched, "function codexLinuxStartupCommandAppServerArgs(")})`, helperContext);
      const producer = vm.runInNewContext(`(${producerText})`, { process, JSON, [baseName]: ["-c", "features.code_mode_host=true"],
        [mappingName]: [], codexLinuxRemoteMobileLocalAppServerArgs: native });
      const args = signOut => Array.from(vm.runInNewContext(consumer[1], {
        [consumer.groups.launch]: { args: producer() }, [consumer.groups.options]: { startupCommand: { args: [...startupArgs, ...(signOut ? ["--startup-sign-out"] : [])] } },
        [configName]: [], [windowsName]: false, codexLinuxStartupCommandAppServerArgs: startup,
      }));
      for (const name of ["candidate", "upstream"]) for (const signOut of [false, true]) {
        const home = path.join(root, `${mode}-${name}-${signOut}`); fs.mkdirSync(home);
        const result = spawnSync("/usr/bin/bwrap", ["--unshare-net", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
          "--bind", root, root, "--clearenv", "--setenv", "HOME", home, "--setenv", "CODEX_HOME", home,
          "--setenv", "PATH", "/usr/bin:/bin", "--chdir", home, inputs[name].path, ...args(signOut)],
        { encoding: "utf8", timeout: 20000, maxBuffer: 262144 });
        assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
        const accepted = await read({ code: result.status, stdout: result.stdout });
        assert.equal(accepted.appServerVersion, "0.166.0-alpha.6");
        assert(Object.hasOwn(accepted.response, "requirements")); cases++;
      }
    }
    // Preserve the real failure as a negative control for the actual reader.
    await assert.rejects(read({ code: 2, stdout: "" }), error => error.reason === "protocol");
    console.log(JSON.stringify({ nativeStartupCases: cases, packagedInput, signedDesktopReader: true, networkBlocked: true, providerModelPrompts: 0 }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
