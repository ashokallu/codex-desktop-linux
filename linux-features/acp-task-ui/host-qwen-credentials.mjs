// Parent-only credential projection. Never import the owner's full Qwen config
// or real key into the isolated agent home.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// Effort names come from the user's configured model and the ACP selector.
// Bound their shape without requiring a rebuild for a new advertised name.
export function isQwenEffortId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}
export const QWEN_BASE_URL = 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1';
export const QWEN_CHAT_URL = QWEN_BASE_URL + '/chat/completions';
export const QWEN_AUTH_ENV = 'QWENCLOUD_TOKEN_PLAN_API_KEY';

async function readQwenConfiguration(home) {
  const file = path.join(home, '.qwen/settings.json');
  let before;
  try { before = await fs.lstat(file); }
  catch (error) {
    if (error.code === 'ENOENT') throw Error('QWEN_CREDENTIAL_NOT_CONFIGURED');
    throw Error('QWEN_CREDENTIAL_UNREADABLE');
  }
  if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() || before.mode & 0o077 ||
      before.size > 128 * 1024 || await fs.realpath(file) !== file) throw Error('QWEN_CREDENTIAL_STORE_UNSAFE');
  const bytes = await fs.readFile(file);
  let value;
  try { value = JSON.parse(bytes); } catch { throw Error('QWEN_CREDENTIAL_STORE_INVALID'); }
  const rows = value?.modelProviders?.openai;
  const matches = Array.isArray(rows) ? rows.filter(row => row?.baseUrl === QWEN_BASE_URL &&
    row.envKey === QWEN_AUTH_ENV && typeof row.id === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(row.id)) : [];
  const key = value?.env?.[QWEN_AUTH_ENV];
  if (!matches.length || matches.length > 32 || new Set(matches.map(row => row.id)).size !== matches.length ||
      typeof key !== 'string' || !key.trim() || key !== key.trim() ||
      key.length > 4096 || /[\x00-\x20\x7f]/.test(key)) throw Error('QWEN_CREDENTIAL_ROUTE_NOT_CONFIGURED');
  const after = await fs.lstat(file);
  if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.mode !== before.mode || !bytes.equals(await fs.readFile(file)))
    throw Error('QWEN_CREDENTIAL_CHANGED_DURING_READ');
  const models = matches.map(row => {
    const source = row.capabilities?.reasoning;
    const reasoning = source && typeof source === 'object' && !Array.isArray(source) ? source : null;
    const efforts = Array.isArray(reasoning?.efforts) ? [...new Set(reasoning.efforts)]
      .filter(effort => isQwenEffortId(effort) && !['none', 'default'].includes(effort)) : [];
    let capability;
    if (efforts.length) {
      const profiles = ['openai-effort', 'openai-reasoning', 'deepseek-openai', 'dashscope-effort'];
      const profile = profiles.includes(reasoning.profile) ? reasoning.profile :
        row.id.startsWith('deepseek-') ? 'deepseek-openai' : 'dashscope-effort';
      capability = { profile, efforts, defaultEffort: efforts.includes(reasoning.defaultEffort)
        ? reasoning.defaultEffort : efforts[0] };
    } else if (reasoning?.toggleOnly === true) capability = { profile: 'dashscope-thinking' };
    const name = typeof row.name === 'string' && row.name.trim() ?
      row.name.replace(/^\[[^\]]+\]\s*/, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : row.id;
    return { id: row.id, name: name || row.id, ...(capability ? { reasoning: capability } : {}) };
  });
  return { key, source: file, models };
}

export async function readQwenCredential(home = os.homedir(), modelId = null) {
  const { key, source, models } = await readQwenConfiguration(home);
  if (modelId !== null && !models.some(model => model.id === modelId)) throw Error('QWEN_CREDENTIAL_ROUTE_NOT_CONFIGURED');
  return { key, source, endpoint: QWEN_BASE_URL };
}

export async function readQwenModels(home = os.homedir()) {
  return (await readQwenConfiguration(home)).models;
}
