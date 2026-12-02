export function primaryFailure(job) {
  const fault = job?.events?.filter(({ type }) => type === "CONNECTION_FAULT").at(-1);
  let detail = null;
  if (fault && fault.evidence?.truncated === false) {
    try { detail = JSON.parse(fault.evidence.preview); } catch {}
  }
  return Object.freeze({
    code: job?.terminal?.reason ?? detail?.code ?? "ADMISSION_FAILED",
    method: typeof detail?.method === "string" ? detail.method : "unknown",
    phase: job?.phase ?? "unknown",
  });
}

export async function releaseAfterPrompt(core, jobId) {
  const observation = core.observe(jobId);
  if (core.state === "READY") return core.release(jobId);
  if (observation.released && observation.releaseMode === "connection-fault") return observation;
  const error = new Error("faulted ACP prompt did not retain a released terminal session");
  error.code = "RELEASE_UNPROVEN";
  throw error;
}
