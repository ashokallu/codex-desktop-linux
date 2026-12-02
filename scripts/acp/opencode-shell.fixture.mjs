// Local fixture for the confined shell lifecycle tests.
export const OPENCODE_SHELL_FILE = '.opencode-shell-check.cjs';
export const OPENCODE_SHELL_ARTIFACT = 'opencode-shell-result.txt';
export const OPENCODE_CANCEL_MARKER = 'opencode-shell-started.txt';
export const openCodeShellCommand = phase => {
  if (!['first', 'followup', 'cancel'].includes(phase)) throw Error('OPENCODE_SHELL_PHASE_INVALID');
  return `/usr/bin/node /workspace/${OPENCODE_SHELL_FILE} ${phase}`;
};
export function openCodeShellFixture({ nonce, file = 'output/value.txt', first = 'first\n', followup = 'revised\n' }) {
  if (!/^[a-f0-9]{32}$/.test(nonce) || !/^[A-Za-z0-9._/-]+$/.test(file) || file.split('/').some(p => ['', '.', '..', '.git'].includes(p)))
    throw Error('OPENCODE_SHELL_FIXTURE_INVALID');
  return `const fs = require('node:fs'), crypto = require('node:crypto'), cp = require('node:child_process');
const nonce = ${JSON.stringify(nonce)}, phase = process.argv[2];
const artifact = '/workspace/${OPENCODE_SHELL_ARTIFACT}';
if (phase === 'cancel') {
  const child = cp.spawn('/usr/bin/node', ['-e', 'setInterval(()=>{},1000)'], {stdio:'ignore'});
  fs.writeFileSync('/workspace/${OPENCODE_CANCEL_MARKER}', nonce + ':ACTIVE:' + crypto.randomBytes(16).toString('hex') + '\\n');
  setInterval(()=>process.stdout.write('OPENCODE_SHELL_ACTIVE\\n'),250);
  child.on('exit',()=>process.exit(99));
} else {
  const expected = phase === 'first' ? ${JSON.stringify(first)} : phase === 'followup' ? ${JSON.stringify(followup)} : null;
  if (expected === null || fs.readFileSync('/workspace/${file}', 'utf8') !== expected) process.exit(23);
  if (phase === 'first') fs.writeFileSync(artifact, nonce + ':SHELL:' + crypto.randomBytes(16).toString('hex') + '\\n', {flag:'wx'});
  else {
    const old = fs.readFileSync(artifact,'utf8');
    if (!new RegExp('^' + nonce + ':SHELL:[a-f0-9]{32}\\\\n$').test(old)) process.exit(24);
    fs.writeFileSync(artifact, old.trimEnd() + ':FOLLOWUP\\n');
  }
}
`;
}
