import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

export const MCODE_XIAOMI_BASE = 'https://token-plan-sgp.xiaomimimo.com/v1';
export const MCODE_XIAOMI_MODEL_IDS = Object.freeze({
  'mimo-v2.6-flash': 'MiMo-V2.6-Flash',
  'mimo-v2.6-pro': 'MiMo-V2.6-Pro',
  'mimo-v2.6-pro-ultraspeed': 'MiMo-V2.6-Pro-UltraSpeed',
});
export const MCODE_XIAOMI_PATH = '/v1/chat/completions';
export const MCODE_XIAOMI_URL = MCODE_XIAOMI_BASE + '/chat/completions';
const MAX_CONFIG_BYTES = 64 * 1024;

function mappingBlock(lines, indent, name) {
  const heading = ' '.repeat(indent) + name + ':';
  const roots = lines.flatMap((line, index) => line.startsWith(heading) ? [index] : []);
  if (roots.length !== 1 || lines[roots[0]].trimEnd() !== heading) return [];
  const block = [];
  for (const line of lines.slice(roots[0] + 1)) {
    if (!line.startsWith(' '.repeat(indent + 1))) break;
    block.push(line);
  }
  return block;
}

// mcode writes this subtree as a block mapping with two-space indentation.
// Read only scalar bindings in that format. Ambiguous or unsupported YAML
// fails closed. Never execute a template or import the rest of the owner file.
export function parseMcodeXiaomiProfile(source) {
  const lines = source.split(/\r?\n/u).filter(line => !/^\s*(?:#|$)/u.test(line));
  const section = mappingBlock(lines, 0, 'custom_provider');
  const providers = new Map();
  let block = null;
  for (const line of section) {
    const heading = /^ {2}(provider-[a-z0-9][a-z0-9-]{0,63}):\s*$/u.exec(line);
    if (heading && providers.has(heading[1])) return null;
    if (heading) {
      block = [];
      providers.set(heading[1], block);
    } else if (/^ {2}\S/u.test(line)) {
      block = null;
    } else if (block) {
      block.push(line);
    }
  }
  const matches = [];
  for (const [id, block] of providers) {
    const scalar = (indent, name, entries = block) => {
      const prefix = ' '.repeat(indent) + name + ':';
      const values = entries.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length).trim());
      if (values.length !== 1) return null;
      const value = values[0];
      if (/^"[^"\\]*"$|^'[^']*'$/u.test(value)) return value.slice(1, -1);
      return /^[a-zA-Z0-9_./:+-]+$/u.test(value) ? value : null;
    };
    const options = mappingBlock(block, 4, 'options');
    if (scalar(4, 'kind') !== 'custom' || scalar(4, 'enabled') !== 'true' ||
        scalar(4, 'api') !== 'openai-completions' || scalar(6, 'baseURL', options) !== MCODE_XIAOMI_BASE ||
        scalar(6, 'authMode', options) !== 'api-key') continue;
    const key = scalar(6, 'apiKey', options);
    if (!key || !/^[a-zA-Z0-9_.-]{16,512}$/u.test(key)) continue;
    const entries = mappingBlock(block, 4, 'models');
    const models = Object.keys(MCODE_XIAOMI_MODEL_IDS).filter(slug =>
      mappingBlock(entries, 6, slug).length > 0);
    if (models.length) matches.push({ id, key, models });
  }
  return matches.length === 1 ? matches[0] : null;
}

export async function readMcodeXiaomiProfile(home) {
  let handle;
  try {
    handle = await open(path.join(home, '.minimax/config.yaml'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() ||
        (info.mode & 0o077) !== 0 || info.size > MAX_CONFIG_BYTES) return null;
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > MAX_CONFIG_BYTES) return null;
    return parseMcodeXiaomiProfile(buffer.toString('utf8', 0, bytesRead));
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

export function mcodeXiaomiGuestProvider({ id, models }, port) {
  return { [id]: { name: 'Xiaomi Token Plan (Singapore)', kind: 'custom', enabled: true,
    api: 'openai-completions',
    options: { baseURL: `http://127.0.0.1:${port}/v1`, authMode: 'api-key', apiKey: 'desktop-parent-broker-placeholder' },
    models: Object.fromEntries(models.map(slug => [slug, {
      name: MCODE_XIAOMI_MODEL_IDS[slug], tool_call: true, reasoning: true,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 1048576, output: 131072 },
      thinking_config: { mode: 'switchable', default_value: 'true' },
    }])) } };
}
