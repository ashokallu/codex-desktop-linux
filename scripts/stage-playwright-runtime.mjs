#!/usr/bin/env node
// Stages the Playwright runtime the shared browser's Playwright transport
// executes inside its confinement.
//
// The staged tree is code the host runs inside the browser's namespace, so it
// is held to the same rule as the browser executable: it must be provable. The
// committed pin names the exact content, and this helper publishes a copy of
// that content whose digest it proves again after the copy, so the tree that
// is published is the tree that was pinned.
//
// A root-owned destination is the production shape: the agent runs as an
// ordinary user and cannot replace what the browser loads. A destination the
// operator owns is a development shape; the route still requires the digest to
// match, and the browser re-proves it inside the confinement before loading.
//
// Nothing here reaches the network. The source tree must already be on this
// host.
//
//   node scripts/stage-playwright-runtime.mjs --source /path/to/playwright-core
//   sudo node scripts/stage-playwright-runtime.mjs --source /path/to/playwright-core
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isImmutableRuntimeTree, piTreeDigest } from './acp/pi-tree-digest.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PIN = path.join(REPO_ROOT, 'linux-features', 'acp-task-ui', 'browser-playwright.json');
const DEFAULT_DESTINATION = '/opt/playwright-core';

export class StagingRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StagingRefusal';
    this.code = code;
  }
}

// Proves that the source tree is the tree the pin names. A symlinked root is
// refused: the digest pins content, not a path that can be redirected.
export async function verifySourceDigest({ source, expected }) {
  if (typeof source !== 'string' || source === '' || !path.isAbsolute(source)) {
    throw new StagingRefusal('PLAYWRIGHT_SOURCE_INVALID', 'the source tree must be an absolute path');
  }
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) {
    throw new StagingRefusal('PLAYWRIGHT_PIN_INVALID', 'the pin must name a sha256 digest');
  }
  let stats = null;
  try {
    stats = fs.statSync(source);
  } catch {
    throw new StagingRefusal('PLAYWRIGHT_SOURCE_MISSING', 'the source tree is not present on this host');
  }
  if (!stats.isDirectory()) {
    throw new StagingRefusal('PLAYWRIGHT_SOURCE_INVALID', 'the source tree must be a directory');
  }
  if (fs.realpathSync(source) !== source) {
    throw new StagingRefusal('PLAYWRIGHT_SOURCE_INVALID', 'the source tree must not be a symlink');
  }
  let digest = null;
  try {
    digest = await piTreeDigest(source);
  } catch {
    throw new StagingRefusal('PLAYWRIGHT_SOURCE_UNREADABLE', 'the source tree could not be read for verification');
  }
  if (digest !== expected) {
    throw new StagingRefusal('PLAYWRIGHT_SOURCE_PIN_MISMATCH',
      `the source tree does not match the pin (expected ${expected}, found ${digest})`);
  }
  return digest;
}

// True when the published tree is as trusted as the browser executable: owned
// by root and not writable by anyone else.
export function isRootOwnedTree(root) {
  return isImmutableRuntimeTree(root);
}

// Copies the verified source into the destination and proves the copy again.
// The copy is published by rename, so the destination never holds a partially
// written tree.
export async function publishTree({ source, destination, expected, requireImmutable = false, replace = false }) {
  if (typeof destination !== 'string' || !path.isAbsolute(destination)) {
    throw new StagingRefusal('PLAYWRIGHT_DESTINATION_INVALID', 'the destination must be an absolute path');
  }
  if (!replace && fs.existsSync(destination)) {
    throw new StagingRefusal('PLAYWRIGHT_DESTINATION_PRESENT', 'the destination already holds a tree');
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o755 });
  const staging = fs.mkdtempSync(path.join(path.dirname(destination), `.${path.basename(destination)}.staging-`));
  const stagingIdentity = fs.lstatSync(staging);
  let reservation = null;
  let backup = null;
  try {
    // A relative symlink is copied verbatim, so the published tree keeps the
    // link text the pin covers. A rewritten link would point outside the
    // published tree and would not match the pin.
    fs.cpSync(source, staging, { recursive: true, dereference: false, verbatimSymlinks: true, preserveTimestamps: true });
    const digest = await piTreeDigest(staging);
    if (digest !== expected) {
      throw new StagingRefusal('PLAYWRIGHT_PUBLISHED_PIN_MISMATCH',
        'the published tree does not match the pin, so it was not published');
    }
    if (requireImmutable && !isImmutableRuntimeTree(staging)) {
      throw new StagingRefusal('PLAYWRIGHT_DESTINATION_NOT_ROOT',
        'the staged tree or its parent path is not root-owned and unwritable');
    }
    if (replace && fs.existsSync(destination)) {
      const backupPath = fs.mkdtempSync(path.join(path.dirname(destination), `.${path.basename(destination)}.backup-`));
      fs.rmdirSync(backupPath);
      fs.renameSync(destination, backupPath);
      backup = backupPath;
    } else {
      try { fs.mkdirSync(destination, { mode: 0o700 }); }
      catch (error) {
        if (error?.code === 'EEXIST')
          throw new StagingRefusal('PLAYWRIGHT_DESTINATION_PRESENT', 'the destination already holds a tree');
        throw error;
      }
      reservation = fs.lstatSync(destination);
      const current = fs.lstatSync(destination);
      if (!current.isDirectory() || current.dev !== reservation.dev || current.ino !== reservation.ino)
        throw new StagingRefusal('PLAYWRIGHT_DESTINATION_CHANGED', 'the destination changed during staging');
    }
    fs.renameSync(staging, destination);
    reservation = null;
    if (backup !== null) {
      fs.rmSync(backup, { recursive: true, force: true });
      backup = null;
    }
  } catch (error) {
    try {
      const current = fs.lstatSync(staging);
      if (current.isDirectory() && current.dev === stagingIdentity.dev && current.ino === stagingIdentity.ino)
        fs.rmSync(staging, { recursive: true, force: true });
    } catch { /* a missing or replaced staging path is not ours to remove */ }
    if (reservation !== null) {
      try {
        const current = fs.lstatSync(destination);
        if (current.isDirectory() && current.dev === reservation.dev && current.ino === reservation.ino)
          fs.rmdirSync(destination);
      } catch { /* preserve a changed or nonempty destination */ }
    }
    if (backup !== null) {
      try {
        if (!fs.existsSync(destination)) {
          fs.renameSync(backup, destination);
        }
      } catch { /* ignored */ }
    }
    if (error instanceof StagingRefusal) throw error;
    throw new StagingRefusal('PLAYWRIGHT_PUBLISH_FAILED', 'the tree could not be published to the destination');
  }
  return destination;
}

function parseArguments(argv) {
  const options = { source: null, destination: DEFAULT_DESTINATION, pin: DEFAULT_PIN, replace: false, allowUnprivileged: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--source') options.source = argv[++index] ?? null;
    else if (argument === '--destination') options.destination = argv[++index] ?? DEFAULT_DESTINATION;
    else if (argument === '--pin') options.pin = argv[++index] ?? DEFAULT_PIN;
    else if (argument === '--replace') options.replace = true;
    else if (argument === '--allow-unprivileged') options.allowUnprivileged = true;
    else throw new StagingRefusal('PLAYWRIGHT_ARGUMENT_INVALID', `unknown argument: ${argument}`);
  }
  if (options.source === null) {
    throw new StagingRefusal('PLAYWRIGHT_ARGUMENT_INVALID', 'the source tree must be named with --source');
  }
  return options;
}

function readPin(pinPath) {
  let config = null;
  try {
    config = JSON.parse(fs.readFileSync(pinPath, 'utf8'));
  } catch {
    throw new StagingRefusal('PLAYWRIGHT_PIN_INVALID', 'the pin could not be read');
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config) ||
      typeof config.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(config.sha256)) {
    throw new StagingRefusal('PLAYWRIGHT_PIN_INVALID', 'the pin must name a sha256 digest');
  }
  return config.sha256;
}

async function main(argv) {
  const options = parseArguments(argv);
  const expected = readPin(options.pin);
  const digest = await verifySourceDigest({ source: options.source, expected });
  if (!options.replace && fs.existsSync(options.destination)) {
    throw new StagingRefusal('PLAYWRIGHT_DESTINATION_PRESENT',
      'the destination already holds a tree; choose a new destination or pass --replace');
  }
  if (!options.allowUnprivileged && typeof process.getuid === 'function' && process.getuid() !== 0) {
    throw new StagingRefusal('PLAYWRIGHT_DESTINATION_NOT_ROOT', 'run this as root or allow a development tree');
  }
  await publishTree({ source: options.source, destination: options.destination, expected,
    requireImmutable: !options.allowUnprivileged, replace: options.replace });
  const rootOwned = isRootOwnedTree(options.destination);
  if (!rootOwned && !options.allowUnprivileged) {
    throw new StagingRefusal('PLAYWRIGHT_DESTINATION_NOT_ROOT',
      'the published tree or its parent path is not root-owned and unwritable');
  }
  process.stdout.write(`${JSON.stringify({
    destination: options.destination, sha256: digest, rootOwned,
  })}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    const code = error?.code ?? 'PLAYWRIGHT_STAGING_FAILED';
    process.stderr.write(`${code}: ${error?.message ?? 'the runtime could not be staged'}\n`);
    process.exitCode = 1;
  });
}
