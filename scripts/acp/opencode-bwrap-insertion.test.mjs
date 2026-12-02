import test from 'node:test';
import assert from 'node:assert/strict';
import { insertOpenCodeBubblewrapOptions, withWriterJobBubblewrapInfo } from './opencode-shell-broker.mjs';
import { parseBwrapArgv } from './stdio-transport.mjs';

test('shell broker inserts options after option values and before the sandbox command', () => {
  const original = ['--setenv', 'VALUE', '--', '--ro-bind', '/usr', '/usr',
    '--remount-ro', '/', '--', '/bin/echo', '--bind'];
  const withInfo = withWriterJobBubblewrapInfo(original);
  const withFilter = insertOpenCodeBubblewrapOptions(withInfo, ['--seccomp', '5']);
  const result = insertOpenCodeBubblewrapOptions(withFilter, ['--dir', '/agent-output'], { beforeRemount: true });
  const grammar = parseBwrapArgv(result);
  assert.deepEqual(grammar.options.find(option => option.flag === '--setenv').values, ['VALUE', '--']);
  assert.ok(grammar.options.some(option => option.flag === '--info-fd'));
  assert.ok(grammar.options.some(option => option.flag === '--seccomp'));
  assert.ok(grammar.options.findIndex(option => option.flag === '--dir') <
    grammar.options.findIndex(option => option.flag === '--remount-ro'));
  assert.deepEqual(result.slice(grammar.commandStart), ['/bin/echo', '--bind']);
});

test('shell broker handles an implicit command boundary', () => {
  const result = withWriterJobBubblewrapInfo(['--ro-bind', '/usr', '/usr', '/usr/bin/true', '--args']);
  const grammar = parseBwrapArgv(result);
  assert.ok(grammar.options.some(option => option.flag === '--info-fd'));
  assert.deepEqual(result.slice(grammar.commandStart), ['/usr/bin/true', '--args']);
});
