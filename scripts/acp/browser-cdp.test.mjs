// Framing and failure tests for the pipe CDP client. No browser is started.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { createCdpPipeClient, encodeCdpFrame } from './browser-cdp.mjs';

function harness(options = {}) {
  const writable = new PassThrough();
  const readable = new PassThrough();
  const commands = [];
  let buffered = '';
  writable.on('data', (chunk) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\0'); end !== -1; end = buffered.indexOf('\0')) {
      commands.push(JSON.parse(buffered.slice(0, end)));
      buffered = buffered.slice(end + 1);
    }
  });
  const client = createCdpPipeClient({ writable, readable, requestTimeoutMs: 1000, ...options });
  return { client, readable, commands };
}

test('frames are NUL-terminated, JSON cannot embed a raw NUL, and replies match by id across split chunks', async (t) => {
  const { client, readable, commands } = harness();
  t.after(() => client.close());
  assert.equal(encodeCdpFrame({ value: 'a\u0000b' }).indexOf(0), encodeCdpFrame({ value: 'a\u0000b' }).length - 1);
  const first = client.send('Browser.getVersion');
  const second = client.send('Target.createTarget', { url: 'about:blank' });
  const reply = `${JSON.stringify({ id: 2, result: { targetId: 'target-1' } })}\0`;
  readable.write(reply.slice(0, 9));
  readable.write(reply.slice(9));
  readable.write(`${JSON.stringify({ id: 1, result: { product: 'Chrome/test' } })}\0`);
  assert.deepEqual(await first, { product: 'Chrome/test' });
  assert.deepEqual(await second, { targetId: 'target-1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(commands.map((command) => command.method), ['Browser.getVersion', 'Target.createTarget']);
});

test('a failed command rejects with a stable code and no browser-provided text', async (t) => {
  const { client, readable } = harness();
  t.after(() => client.close());
  const pending = client.send('Page.navigate', { url: 'about:blank' });
  readable.write(`${JSON.stringify({ id: 1, error: { code: -32000, message: 'secret /home/user detail' } })}\0`);
  await assert.rejects(pending, (error) => error.code === 'CDP_COMMAND_FAILED' && !error.message.includes('secret'));
});

test('a malformed frame fails every pending command', async (t) => {
  const { client, readable } = harness();
  t.after(() => client.close());
  const pending = client.send('Browser.getVersion');
  readable.write('not json\0');
  await assert.rejects(pending, { code: 'CDP_FRAME_INVALID' });
});

test('an unbounded frame without a terminator is refused at the broker limit', async (t) => {
  const { client, readable } = harness({ frameLimitBytes: 1000 });
  t.after(() => client.close());
  const pending = client.send('Browser.getVersion');
  readable.write('x'.repeat(2000));
  await assert.rejects(pending, { code: 'CDP_FRAME_TOO_LARGE' });
});

test('a terminated frame exceeding the frame limit is refused before dispatch', async (t) => {
  const { client, readable } = harness({ frameLimitBytes: 1000 });
  t.after(() => client.close());
  const pending = client.send('Browser.getVersion');
  readable.write(`${'x'.repeat(2000)}\0`);
  await assert.rejects(pending, { code: 'CDP_FRAME_TOO_LARGE' });
});

test('only Domain.method names are sent to the browser', async (t) => {
  const { client, commands } = harness();
  t.after(() => client.close());
  await assert.rejects(client.send('Runtime.evaluate; rm -rf /'), { code: 'CDP_METHOD_INVALID' });
  await assert.rejects(client.send('Page'), { code: 'CDP_METHOD_INVALID' });
  assert.deepEqual(commands, []);
});

test('a silent browser times out instead of hanging the broker', async (t) => {
  const { client } = harness({ requestTimeoutMs: 40 });
  t.after(() => client.close());
  await assert.rejects(client.send('Browser.getVersion'), { code: 'CDP_TIMEOUT' });
});
