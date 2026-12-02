"use strict";

// Bind the signed notification service by semantic anchors and require each
// producer edit exactly once. Any partial or duplicated service stays untouched.
const MARKER = "codexLinuxTaskOutcomeProducerPatchV8";
const DISPATCH = "codexLinuxAttentionDispatchMessage";
const ATTENTION = "codex-linux-attention-event";
const OUTCOME = "codex-linux-task-outcome";
const ID = "[A-Za-z_$][\\w$]*";

// Keep the upstream list's lifetime and pruning, but retain turn identity as
// well as unread state. A newly discovered unread task is history, not proof
// of a completion observed by this notification service.
function codexLinuxAttentionRemoteSnapshot(task) {
  const turn = task.task_status_display?.latest_turn_status_display;
  return { unread: task.has_unread_turn, turnId: turn?.turn_id, status: turn?.status };
}

function codexLinuxAttentionRemoteTransition(previous, task) {
  if (previous == null) return false;
  const current = codexLinuxAttentionRemoteSnapshot(task), terminal = ["completed", "failed", "interrupted", "cancelled"];
  return typeof previous.turnId === "string" && previous.turnId.length > 0 &&
    typeof current.turnId === "string" && current.turnId.length > 0 && terminal.includes(current.status) &&
    (previous.turnId !== current.turnId || typeof previous.status === "string" && !terminal.includes(previous.status));
}

const REMOTE_HELPERS = codexLinuxAttentionRemoteSnapshot.toString() + codexLinuxAttentionRemoteTransition.toString();

// A completed compaction turn can carry an older assistant message. Only a
// final answer after its last compaction represents a new user-facing outcome.
function codexLinuxAttentionCompactionOnly(completedTurn) {
  const items = completedTurn?.turn?.items;
  if (!Array.isArray(items)) return false;
  const last = items.findLastIndex(item => item?.type === "contextCompaction");
  return last >= 0 && !items.slice(last + 1).some(item => item?.type === "agentMessage" &&
    (item.phase == null || item.phase === "final_answer") && typeof item.text === "string" && item.text.trim().length > 0);
}
const COMPACTION_HELPER = codexLinuxAttentionCompactionOnly.toString();

function dispatch(message, payload) {
  return `${DISPATCH}(${JSON.stringify(message)},${payload})`;
}

function uniqueMatch(source, pattern) {
  const matches = [...source.matchAll(new RegExp(pattern, "gu"))];
  return matches.length === 1 ? matches[0] : null;
}

function resolveNames(source, questionSource = source) {
  const service = uniqueMatch(source,
    `function (${ID})\\(e,t\\)\\{(${ID})\\.info\\(\`\\[desktop-notifications\\] service starting\`\\)`);
  if (service == null) return null;
  const body = source.slice(service.index, service.index + 8_000);
  const hard = uniqueMatch(body,
    `function (${ID})\\(e,r\\)\\{return ([^;]{1,500}?)\\?!0:(${ID})\\(\\)\\}`);
  const quiet = uniqueMatch(body,
    `let i=(${ID})\\(t\\);if\\(i==null\\)\\{${ID}\\.debug\\(\`\\[desktop-notifications\\] suppressed quiet turn-complete\``);
  const badge = uniqueMatch(source, `(${ID})\\.dispatchMessage\\(\`electron-set-badge-count\`,\\{count:`);
  const remote = uniqueMatch(source,
    `n\\.set\\(r\\.id,i\\),!\\(e\\|\\|!i\\|\\|(${ID})\\)&&(${ID})\\(\\{scope:t,task:r\\}\\)`);
  const remoteSeed = uniqueMatch(source, `for\\(let t of e\\)n\\.set\\(t\\.id,t\\.has_unread_turn\\);`);
  const remotePrevious = uniqueMatch(source, `let e=n\\.get\\(r\\.id\\)\\?\\?!1,i=r\\.has_unread_turn;`);
  const questionService = uniqueMatch(questionSource,
    `function (${ID})\\(\\{scope:e,hostId:t,shouldSuppress:n,getNavigation:r,showNotification:i\\}\\)`);
  // 26.1002 added a shared-thread-access guard ahead of the hidden predicate.
  const hidden = uniqueMatch(body, `r\\.signal\\.aborted\\|\\|e\\?\\.threadAccess===\`shared\`\\|\\|(${ID})\\(e\\)\\|\\|c!=null&&`);
  const questionGuard = uniqueMatch(questionSource,
    `if\\(!(${ID})\\|\\|e\\.get\\((${ID}),t\\)!==o\\|\\|(${ID})!==l\\|\\|(${ID})!==(${ID})\\|\\|(${ID})\\?\\.role===\`follower\`\\|\\|(${ID})===void 0\\)return;`);
  const questionDelete = uniqueMatch(questionSource, `if\\(!s\\.delete\\((${ID})\\)\\)return;`);
  const questionStart = uniqueMatch(questionSource, `(${ID})\\|\\|\\(\\1=!0,i\\(\\{id:(${ID}),kind:\`question\``);
  const remoteMode = uniqueMatch(source, `,(${ID})=(${ID})\\?\\?\`unfocused\`,(${ID})=\\1===\`off\``);
  if (![hard, quiet, badge, remote, remoteSeed, remotePrevious, questionService, hidden, questionGuard, questionDelete, questionStart, remoteMode].every(Boolean)) return null;
  return {
    service: service[1],
    log: service[2],
    hard: hard[1],
    hardPredicate: hard[2],
    quiet: quiet[1],
    badge: badge[1],
    remote: remote[2],
    remoteSeed: remoteSeed[0],
    remotePrevious: remotePrevious[0],
    remoteSuppression: remote[1],
    remoteMode: remoteMode[2],
    questionService: questionService[1],
    hidden: hidden[1],
    questionGuard: questionGuard[0],
    questionThread: questionGuard[7],
    questionDelete: questionDelete[0],
    questionKey: questionDelete[1],
    questionStart: questionStart[0],
  };
}

function isModernProducerSource(source) {
  return typeof source === "string" && resolveNames(source) != null;
}

function buildEdits(names) {
  const { service, log, hard, hardPredicate, quiet, remote, hidden, remoteSuppression, remoteMode } = names;
  return [
    [
      'event:`turn-completed`,listener:n}',
      'event:`turn-completed`,includeCompletedTurn:!0,listener:({event:e,completedTurn:t})=>' +
        'n({...e,codexLinuxCompactionOnly:codexLinuxAttentionCompactionOnly(t)})}',
    ],
    [
      `function ${service}(e,t){`,
      `function ${service}(e,t){` +
        `function codexLinuxAttentionTurnHard(e,r){return ${hardPredicate}}` +
        'function codexLinuxAttentionTurnModeOff(){return(t.getTurnMode?.()??`unfocused`)===`off`}' +
        'function codexLinuxAttentionRequestDisabled(e){return(e===`permission`?t.getPermissionsEnabled?.():t.getQuestionsEnabled?.())===!1}',
    ],
    [
      `(t,r)=>{if(${hard}(t,r)){${log}.debug(\`[desktop-notifications] suppressed turn-complete\``,
      `(t,r)=>{if(!t.codexLinuxCompactionOnly&&!codexLinuxAttentionTurnHard(t,r)&&!codexLinuxAttentionTurnModeOff()&&` +
        `!${hidden}(r)&&${quiet}(t)!=null&&typeof t.turnId==="string"&&t.turnId.length>0)` +
        dispatch(OUTCOME, '{conversationId:t.conversationId,transitionId:"turn-"+t.turnId,status:t.turn?.status??t.status??null}') + ";" +
        `if(${hard}(t,r)){${log}.debug(\`[desktop-notifications] suppressed turn-complete\``,
    ],
    [
      `(t,i)=>{if(h(t.conversationId,\`permission\`)){${log}.debug(\`[desktop-notifications] suppressed approval\``,
      `(t,i)=>{!codexLinuxAttentionRequestDisabled("permission")&&!${hidden}(i)&&` +
        dispatch(ATTENTION, '{action:"start",kind:"permission",conversationId:t.conversationId,transitionId:"approval-"+e+"-"+t.requestId}') + ";" +
        `if(h(t.conversationId,\`permission\`)){${log}.debug(\`[desktop-notifications] suppressed approval\``,
    ],
    [
      `(t,r)=>{if(h(t.conversationId,\`question\`)){${log}.debug(\`[desktop-notifications] suppressed question\``,
      `(t,r)=>{!codexLinuxAttentionRequestDisabled("question")&&!${hidden}(r)&&` +
        dispatch(ATTENTION, '{action:"start",kind:"question",conversationId:t.conversationId,transitionId:"question-"+e+"-"+t.requestId}') + ";" +
        `if(h(t.conversationId,\`question\`)){${log}.debug(\`[desktop-notifications] suppressed question\``,
    ],
    [
      "t=>{for(let r of[`approval`,`question`])",
      "t=>{" +
        dispatch(ATTENTION, '{action:"stop",transitionId:"approval-"+e+"-"+t.params.requestId}') + ";" +
        dispatch(ATTENTION, '{action:"stop",transitionId:"question-"+e+"-"+t.params.requestId}') + ";" +
        "for(let r of[`approval`,`question`])",
    ],
    [
      "shouldSuppress:e=>h(e,`question`)",
      'shouldSuppress:e=>codexLinuxAttentionRequestDisabled("question")',
    ],
    [
      names.questionGuard,
      names.questionGuard.replace(")return;", `||${names.questionHidden ?? hidden}(${names.questionThread}))return;`),
    ],
    [
      names.questionDelete,
      names.questionDelete + dispatch(ATTENTION, `{action:"stop",transitionId:${names.questionKey}}`) + ";",
    ],
    [
      names.questionStart,
      names.questionStart.replace(",i({", ",((notification,...args)=>{" + dispatch(ATTENTION,
        '{action:"start",kind:"question",conversationId:notification.conversationId,transitionId:notification.id}') +
        ";return i(notification,...args)})({"),
    ],
    [
      `n.set(r.id,i),!(e||!i||${remoteSuppression})&&${remote}({scope:t,task:r})`,
      `n.set(r.id,codexLinuxAttentionRemoteSnapshot(r)),!e&&i&&` +
        `codexLinuxAttentionRemoteTransition(codexLinuxRemotePrevious,r)&&(${remoteMode}??\`unfocused\`)!==\`off\`&&` +
        dispatch(OUTCOME,
          '{conversationId:r.id,transitionId:"remote-turn-"+r.id+"-"+r.task_status_display.latest_turn_status_display.turn_id,status:r.task_status_display.latest_turn_status_display.status??null}') +
        `,!(e||!i||${remoteSuppression})&&${remote}({scope:t,task:r})`,
    ],
    [names.remoteSeed, "for(let t of e)n.set(t.id,codexLinuxAttentionRemoteSnapshot(t));"],
    [names.remotePrevious, "let codexLinuxRemotePrevious=n.get(r.id),e=codexLinuxRemotePrevious?.unread??!1,i=r.has_unread_turn;"],
  ];
}

function applyModernTaskOutcomeProducerPatch(source) {
  if (source.includes(MARKER)) return source;
  if (source.includes(DISPATCH) || source.includes("codexLinuxAttentionTurnHard") || source.includes("codexLinuxAttentionRemoteSnapshot")) return source;
  const names = resolveNames(source);
  if (names == null) return source;
  const edits = buildEdits(names);
  if (!edits.every(([before]) => source.split(before).length - 1 === 1)) return source;
  let patched = source;
  for (const [before, after] of edits) patched = patched.replace(before, () => after);
  const strict = patched.startsWith('"use strict";') ? '"use strict";'.length : 0;
  const bridge = `function ${DISPATCH}(e,t){${names.badge}.dispatchMessage(e,t)}`;
  return patched.slice(0, strict) + `/*${MARKER}*/${REMOTE_HELPERS}${COMPACTION_HELPER}${bridge}` + patched.slice(strict);
}

function applyModernTaskOutcomeProducerSources(source, questionSource, questionBindings) {
  const names = resolveNames(source, questionSource);
  if (!names || [source, questionSource].some(text => text.includes(MARKER) || text.includes(DISPATCH) || text.includes("codexLinuxAttentionRemoteSnapshot"))) return null;
  names.questionHidden = questionBindings.hidden;
  const edits = buildEdits(names);
  let main = source, question = questionSource;
  for (let i = 0; i < edits.length; i++) {
    const [before, after] = edits[i], isQuestion = i >= 7 && i <= 9;
    const text = isQuestion ? question : main;
    if (text.split(before).length !== 2) return null;
    if (isQuestion) question = text.replace(before, () => after);
    else main = text.replace(before, () => after);
  }
  main = `/*${MARKER}*/${REMOTE_HELPERS}${COMPACTION_HELPER}function ${DISPATCH}(e,t){${names.badge}.dispatchMessage(e,t)}` + main;
  question = `function ${DISPATCH}(e,t){${questionBindings.badge}.dispatchMessage(e,t)}` + question;
  return { main, question };
}

module.exports = { applyModernTaskOutcomeProducerPatch, applyModernTaskOutcomeProducerSources, resolveNames, isModernProducerSource, MARKER, REMOTE_HELPERS, COMPACTION_HELPER };
