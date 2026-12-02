"use strict";

// Session-cache transports are provider-specific. Each profile records the
// endpoint, the provider-specific session header, and the one capability the
// transport actually depends on.
//
// replaysStoredState is load-bearing. The transport links a request to its
// predecessor with previous_response_id and sends only the new items. That is
// correct only when the provider restores the earlier context for the model.
// An endpoint that accepts previous_response_id but does not restore the
// context would silently truncate the conversation: the app would believe the
// chain is intact while the model answered from a partial history.
//
// Capability is established by running session-cache-probe.mjs against the
// endpoint, never by assumption. A profile that cannot replay stored state
// stays out of the transport and refuses the opt-in instead of degrading
// silently.
module.exports = {
  SESSION_CACHE_PROVIDERS: Object.freeze({
    qwencloud: Object.freeze({
      id: "qwencloud",
      endpoint: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
      headers: Object.freeze({ "x-dashscope-session-cache": "enable" }),
      envKey: "QWENCLOUD_API_KEY",
      probeModel: "qwen3.8-max",
      replaysStoredState: true,
      deletesResponses: true,
      verifiedOn: "2026-10-26",
    }),
    minimax: Object.freeze({
      id: "minimax",
      endpoint: "https://api.minimax.io/v1",
      headers: Object.freeze({}),
      envKey: "MINIMAX_API_KEY",
      probeModel: "MiniMax-M3.1-Flash",
      replaysStoredState: false,
      deletesResponses: false,
      verifiedOn: "2026-10-26",
      limitation: "The endpoint accepts previous_response_id and lowers the billed input, but it reports store=false, does not expose GET or DELETE /responses/{id}, and does not give the model the stored context. Linking requests would silently truncate the conversation.",
    }),
  }),
};
