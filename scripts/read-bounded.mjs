#!/usr/bin/env node
// Emit a file window only after the entire requested output fits the limit.
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep a single displayed window small enough for normal tool-output budgets.
// Callers still need headroom for encoding and must check truncation themselves.
const LIMIT = 1024;

function integer(value, minimum) {
  if (!/^(0|[1-9][0-9]*)$/.test(value ?? '')) throw Error('Invalid range');
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum) throw Error('Invalid range');
  return result;
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');
}

async function checkedFile(file) {
  const canonical = await fs.realpath(file);
  const cacheRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'codex-desktop-dev', 'bounded-reads');
  const witness = path.join(cacheRoot, createHash('sha256').update(canonical).digest('hex') + '.json');
  const handle = await fs.open(canonical, 'r');
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile()) { await handle.close(); throw Error('A regular file is required'); }
  return { canonical, cacheRoot, witness, handle, stat };
}

async function isPrivateEvidence(file) {
  const codexRoots = [path.join(os.homedir(), '.codex')];
  if (process.env.CODEX_HOME) codexRoots.push(path.resolve(process.env.CODEX_HOME));
  const candidates = codexRoots.flatMap(root => ['memories', 'sessions'].map(name => path.join(root, name)));
  if (process.env.CODEX_BOUNDED_EXTRA_PRIVATE_DIR) candidates.push(process.env.CODEX_BOUNDED_EXTRA_PRIVATE_DIR);
  for (const candidate of candidates) {
    let root;
    try { root = await fs.realpath(candidate); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const relative = path.relative(root, file);
    if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) return true;
  }
  return false;
}

async function inspect(file) {
  const checked = await checkedFile(file);
  try {
    let lines = 0;
    for await (const chunk of checked.handle.createReadStream({ autoClose: false })) {
      for (const byte of chunk) if (byte === 10) lines++;
    }
    if (fingerprint(await checked.handle.stat({ bigint: true })) !== fingerprint(checked.stat))
      throw Error('File changed during inspection; inspect it again');
    await fs.mkdir(checked.cacheRoot, { recursive: true, mode: 0o700 });
    const temp = `${checked.witness}.${randomUUID()}`;
    try {
      await fs.writeFile(temp, JSON.stringify({ fingerprint: fingerprint(checked.stat) }), { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, checked.witness);
    } finally { await fs.rm(temp, { force: true }); }
    process.stdout.write(JSON.stringify({ bytes: String(checked.stat.size), lines }) + '\n');
  } finally { await checked.handle.close(); }
}

async function readWindow(handle, first, last, allowEmpty = false) {
  const parts = [];
  let length = 0;
  let line = 1;
  for await (const chunk of handle.createReadStream({ autoClose: false })) {
    let offset = 0;
    while (offset < chunk.length && line <= last) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      if (line >= first) {
        length += end - offset;
        if (length > LIMIT) throw Error(`Requested output exceeds ${LIMIT} bytes; choose a smaller window`);
        parts.push(chunk.subarray(offset, end));
      }
      if (newline >= 0) line++;
      offset = end;
    }
    if (line > last) break;
  }
  if (length === 0 && !allowEmpty) throw Error('Requested window contains no file content');
  return Buffer.concat(parts, length);
}

async function main(args) {
  const [mode, file, firstArg, lastArg, ...extra] = args;
  if (!file || extra.length) throw Error('Usage: read-bounded.mjs inspect FILE | whole FILE | lines FILE FIRST LAST | bytes FILE OFFSET LENGTH');
  if (mode === 'inspect' && firstArg === undefined && lastArg === undefined) return inspect(file);
  const checked = await checkedFile(file);
  try {
    if (await isPrivateEvidence(checked.canonical))
      throw Error('Private memory and session evidence must be filtered inside the tool wrapper before display');
    let witness;
    try { witness = JSON.parse(await fs.readFile(checked.witness, 'utf8')); } catch { witness = null; }
    if (witness?.fingerprint !== fingerprint(checked.stat))
      throw Error('Inspect this unchanged file in a completed tool call before reading');
    let output;
    if (mode === 'whole' && firstArg === undefined && lastArg === undefined) {
      if (checked.stat.size > BigInt(LIMIT)) throw Error(`Requested output exceeds ${LIMIT} bytes; choose a smaller window`);
      output = await readWindow(checked.handle, 1, Infinity, true);
    } else if (mode === 'lines') {
      const first = integer(firstArg, 1), last = integer(lastArg, 1);
      if (last < first) throw Error('Invalid range');
      output = await readWindow(checked.handle, first, last);
    } else if (mode === 'bytes') {
      const offset = integer(firstArg, 0), length = integer(lastArg, 1);
      if (length > LIMIT) throw Error(`Requested output exceeds ${LIMIT} bytes; choose a smaller window`);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await checked.handle.read(buffer, 0, length, offset);
      if (bytesRead === 0) throw Error('Requested window contains no file content');
      output = buffer.subarray(0, bytesRead);
    } else {
      throw Error('Usage: read-bounded.mjs inspect FILE | whole FILE | lines FILE FIRST LAST | bytes FILE OFFSET LENGTH');
    }
    if (fingerprint(await checked.handle.stat({ bigint: true })) !== fingerprint(checked.stat))
      throw Error('File changed while reading; inspect it again');
    process.stdout.write(output);
  } finally { await checked.handle.close(); }
}

export { checkedFile, fingerprint, isPrivateEvidence };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`read-bounded: ${error.message}\n`);
    process.exitCode = 1;
  });
}
