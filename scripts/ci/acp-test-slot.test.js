const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const slot = path.join(__dirname, 'acp-test-slot.sh');
const runner = 'const fs=require("node:fs");const f=process.argv[1];setInterval(()=>{if(fs.existsSync(f))process.exit(0)},10);setTimeout(()=>process.exit(0),4000)';

function start(command, args, env) {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

async function waitFor(predicate) {
  for (let i = 0; i < 200 && !(await predicate()); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(await predicate(), 'the test slot holder should start');
}

test('a busy test slot identifies its owner and fails a bounded waiter', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'acp-test-slot-'));
  const lock = path.join(dir, 'lock'), release = path.join(dir, 'release');
  const secret = 'private-argument-must-not-be-reported';
  const env = { ...process.env, ACP_TEST_SLOT_LOCK: lock, ACP_TEST_SLOT_TMPDIR: dir,
    ACP_TEST_SLOT_OWNER: 'Workhorse A', ACP_TEST_SLOT_WAIT_SECONDS: '0' };
  const holder = start('bash', [slot, process.execPath, '-e', runner, '--', release, 'sample.test.mjs', secret], env);
  try {
    await waitFor(async () => { try { await stat(`${lock}.owner`); return true; } catch { return false; } });
    const metadata = await readFile(`${lock}.owner`, 'utf8');
    assert.equal((await stat(`${lock}.owner`)).mode & 0o077, 0);
    assert.equal(metadata.includes(secret), false);

    const status = await start('bash', [slot, '--status'], env).done;
    assert.equal(status.code, 75);
    assert.match(status.stdout, /Workhorse A/);
    assert.match(status.stdout, /PID [0-9]+/);
    assert.match(status.stdout, /sample\.test\.mjs/);
    assert.equal((status.stdout + status.stderr).includes(secret), false);

    const waiter = await start('bash', [slot, process.execPath, '-e', 'process.exit(0)'], env).done;
    assert.equal(waiter.code, 75);
    assert.match(waiter.stderr, /Workhorse A/);
    assert.match(waiter.stderr, /still busy/);
  } finally {
    await writeFile(release, 'release');
    await holder.done;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a free slot ignores stale owner metadata', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'acp-test-slot-free-'));
  const lock = path.join(dir, 'lock');
  const env = { ...process.env, ACP_TEST_SLOT_LOCK: lock, ACP_TEST_SLOT_TMPDIR: dir };
  try {
    await writeFile(`${lock}.owner`, '{"version":1}', { mode: 0o600 });
    const status = await start('bash', [slot, '--status'], env).done;
    assert.equal(status.code, 0);
    assert.match(status.stdout, /slot is free/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the slot preserves a test command failure and is released', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'acp-test-slot-failure-'));
  const env = { ...process.env, ACP_TEST_SLOT_LOCK: path.join(dir, 'lock'), ACP_TEST_SLOT_TMPDIR: dir };
  try {
    const command = await start('bash', [slot, process.execPath, '-e', 'process.exit(23)'], env).done;
    assert.equal(command.code, 23);
    const status = await start('bash', [slot, '--status'], env).done;
    assert.equal(status.code, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a legacy holder is reported without claiming unverified ownership', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'acp-test-slot-legacy-'));
  const lock = path.join(dir, 'lock'), release = path.join(dir, 'release');
  const env = { ...process.env, ACP_TEST_SLOT_LOCK: lock, ACP_TEST_SLOT_TMPDIR: dir };
  const holder = start('flock', ['-x', lock, process.execPath, '-e', runner, '--', release, 'legacy.test.mjs'], env);
  let waiter;
  try {
    await waitFor(async () => (await start('bash', [slot, '--status'], env).done).code === 75);
    waiter = start('flock', ['-x', lock, process.execPath, '-e', runner, '--', release, 'waiting.test.mjs'], env);
    await new Promise(resolve => setTimeout(resolve, 30));
    const status = await start('bash', [slot, '--status'], env).done;
    assert.equal(status.code, 75);
    assert.match(status.stdout, /metadata is unavailable or stale/);
    assert.match(status.stdout, /PID [0-9]+/);
    assert.equal(status.stdout.includes(`Kernel lock owner PID ${waiter.child.pid}.`), false);
  } finally {
    await writeFile(release, 'release');
    await holder.done;
    if (waiter) await waiter.done;
    await rm(dir, { recursive: true, force: true });
  }
});
