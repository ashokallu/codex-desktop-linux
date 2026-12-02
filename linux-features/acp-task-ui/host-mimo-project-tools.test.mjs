// The project-free MiMo route decision. It is provider-free so the route can
// be checked without an installed MiMo CLI.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mimoPermissionMap, mimoProjectToolsOptions } from './host-mimo-runtime.mjs';

test('a project-free MiMo session carries the granted services and no other service', () => {
  assert.deepEqual(mimoProjectToolsOptions({ projectRoot: null, diagnostics: null, ownerMcp: null }),
    { enabled: false, diagnostics: null, ownerMcp: null });
  // A granted endpoint is never silently dropped: the project route carries it.
  const diagnostics = { socketPath: '/tmp/broker.sock', token: 'a'.repeat(64) };
  const bound = mimoProjectToolsOptions({ projectRoot: '/project', diagnostics, ownerMcp: null });
  assert.equal(bound.enabled, true);
  assert.deepEqual(bound.diagnostics, diagnostics);
  // A project-free session keeps the separately granted services. The
  // transport decides which of them it can serve without dropping one.
  assert.deepEqual(mimoProjectToolsOptions({ projectRoot: null, diagnostics, ownerMcp: null }),
    { enabled: false, diagnostics, ownerMcp: null });
  assert.deepEqual(mimoProjectToolsOptions({ projectRoot: null, diagnostics: null, ownerMcp: {} }),
    { enabled: false, diagnostics: null, ownerMcp: {} });
});

// The bounded memory tools travel with the memory grant, not with the
// project. A project-free session that serves them must be allowed to call
// them, or MiMo denies the calls its own transport advertises.
test('a project-free MiMo session allows the memory tools its grant carries', () => {
  const free = mimoPermissionMap({ projectRoot: null, memoryGranted: true });
  assert.equal(free['*'], 'deny');
  assert.equal(free['codex-project-tools_memory_search'], 'allow');
  assert.equal(free['codex-project-tools_memory_read'], 'allow');
  // The project tools stay out of a project-free session.
  assert.equal(free['codex-project-tools_shell'], undefined);
  assert.equal(free['codex-project-tools_web_search'], undefined);
  // Without a grant the memory tools are not allowed either.
  const ungranted = mimoPermissionMap({ projectRoot: null });
  assert.equal(ungranted['codex-project-tools_memory_search'], undefined);
  assert.equal(ungranted['codex-project-tools_memory_read'], undefined);
  // Diagnostics and owner MCP need a project root, so a project-free map
  // keeps the default deny even when those options are set.
  const deniedServices = mimoPermissionMap({ projectRoot: null, diagnostics: { ok: true },
    ownerMcp: { servers: [{ name: 'owner' }] }, memoryGranted: true });
  assert.equal(deniedServices['codex-project-tools_host_diagnostics'], undefined);
  assert.equal(deniedServices['owner_*'], undefined);
  assert.equal(deniedServices['codex-project-tools_memory_read'], 'allow');
  // A project-bound session keeps the allows it had.
  const bound = mimoPermissionMap({ projectRoot: '/project', memoryGranted: true });
  assert.equal(bound['codex-project-tools_shell'], 'allow');
  assert.equal(bound['codex-project-tools_web_search'], 'allow');
  assert.equal(bound['codex-project-tools_memory_search'], 'allow');
});
