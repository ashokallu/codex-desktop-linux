// Verifier thread for the Qwen CLI tree digest. The parent process owns the
// deadline, the single-flight slot and the thread's lifetime. This module only
// runs the shared walk with the options it was started with and posts either the
// walk's result or the error's name, message and code. It is a real module file
// so that `node --check` and the focused tests parse it.
import { parentPort, workerData } from 'node:worker_threads';
import { systemTreeDigest } from './host-system-runtime.mjs';

async function postDigest() {
  try {
    const observed = await systemTreeDigest(workerData.root, workerData.options);
    parentPort.postMessage({ ok: true, observed });
  } catch (error) {
    parentPort.postMessage({ ok: false, name: String(error?.name ?? 'Error'),
      message: String(error?.message ?? error), code: error?.code ?? null });
  }
}

postDigest();
