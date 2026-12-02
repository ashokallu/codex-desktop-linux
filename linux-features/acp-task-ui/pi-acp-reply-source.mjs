// Improve settlement for the known Pi adapter layout without changing the
// installed file. Other system adapter layouts run as supplied by the vendor;
// they are not rejected merely because their source has changed.
export function preparePiAcpSource(source) {
  if (typeof source !== 'string') throw TypeError('Pi adapter source must be text');
  const pendingTurnDeclarations = [
    '    this.pendingTurn = { resolve: t.resolve, reject: t.reject };',
    '    this.pendingTurn = { title: t.title, resolve: t.resolve, reject: t.reject };',
  ].filter(declaration => source.includes(declaration));
  if (pendingTurnDeclarations.length !== 1) return source;
  const [pendingTurn] = pendingTurnDeclarations;
  const replacements = [
    ['      title: bashCommand(params.args) ?? params.toolName,\n      kind: "execute",',
      '      title: bashCommand(params.args) ?? params.toolName,\n      rawInput: params.args,\n      kind: "execute",'],
    ['  return typeof exitCode === "number" ? exitCode : isError ? 1 : 0;',
      '  return Number.isSafeInteger(exitCode) ? exitCode : null;'],
    ['  lastEmit = Promise.resolve();',
      '  lastEmit = Promise.resolve();\n  nativeReplyText = "";\n  nativeAgentStop = "error";'],
    ['    const reason = this.cancelRequested ? "cancelled" : "end_turn";',
      '    const reason = this.cancelRequested ? "cancelled" : this.nativeAgentStop;'],
    [pendingTurn,
      '    this.nativeReplyText = "";\n    this.nativeAgentStop = "error";\n' + pendingTurn],
    ['      case "message_update": {',
      `      case "message_start": {
        if (ev.message?.role === "assistant") {
          this.nativeReplyText = "";
          this.nativeAgentStop = "error";
        }
        break;
      }
      case "message_end": {
        if (ev.message?.role !== "assistant") break;
        const text = Array.isArray(ev.message.content) ? ev.message.content
          .filter(part => part?.type === "text" && typeof part.text === "string")
          .map(part => part.text).join("") : "";
        if (Buffer.byteLength(text) > 16 * 1024 * 1024 || !text.startsWith(this.nativeReplyText)) {
          this.nativeAgentStop = "error";
          break;
        }
        const tail = text.slice(this.nativeReplyText.length);
        if (tail) this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
        this.nativeReplyText = text;
        this.nativeAgentStop = ev.message.stopReason === "length" ? "max_tokens"
          : ev.message.stopReason === "toolUse" || ev.message.stopReason === "stop" && text.length > 0 ? "end_turn" : "error";
        break;
      }
      case "message_update": {`],
    ['        if (ame?.type === "text_delta" && typeof ame.delta === "string") {',
      `        if (ame?.type === "text_delta" && typeof ame.delta === "string") {
          if (Buffer.byteLength(this.nativeReplyText) + Buffer.byteLength(ame.delta) > 16 * 1024 * 1024) {
            this.nativeAgentStop = "error";
            break;
          }
          this.nativeReplyText += ame.delta;`],
    ['    const stopReason = result === "error" ? session.wasCancelRequested() ? "cancelled" : "end_turn" : result;',
      '    if (result === "error" && !session.wasCancelRequested()) throw RequestError3.internalError({}, "PI_NATIVE_AGENT_ERROR");\n    const stopReason = result === "error" ? "cancelled" : result;'],
  ];
  if (replacements.some(([before]) => source.split(before).length !== 2)) return source;
  for (const [before, after] of replacements) source = source.replace(before, after);
  return source;
}
