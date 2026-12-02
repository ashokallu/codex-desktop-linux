'use strict';

const vscode = require('vscode');
const { randomBytes, createHash } = require('node:crypto');
const { lstatSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const maxTextBytes = 1024 * 1024;
const maxFrameBytes = 8 * maxTextBytes;
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const rejected = { status: 'rejected' };
const uncertain = { status: 'unknown' };
let binding;

function closeBinding() {
  const bound = binding;
  if (!bound) return;
  binding = undefined;
  clearTimeout(bound.timer);
  for (const socket of bound.sockets) socket.destroy();
  bound.server.close();
}

async function handle(bound, request) {
  const { editor, document, version } = bound;
  if (binding !== bound || bound.retired || request?.version !== 1 ||
      request.provider !== 'vscode' || !(Date.now() < request.deadline_ms) ||
      !vscode.window.state.focused || vscode.window.activeTextEditor !== editor ||
      document.isClosed || document.version !== version) {
    return rejected;
  }
  const text = document.getText();
  if (Buffer.byteLength(text) > maxTextBytes || Buffer.from(text).toString() !== text) return rejected;
  const points = Array.from(text);
  const count = points.length;
  const { range_start: start, range_end: end, edit } = request;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > count ||
      (request.include_text && count > request.max_characters)) {
    return rejected;
  }
  const toPoint = position => Array.from(text.slice(0, document.offsetAt(position))).length;
  if (editor.selections.length !== 1) return rejected;
  const selections = editor.selections.filter(selection => !selection.isEmpty).map(selection => ({
    start_offset: toPoint(selection.start),
    end_offset: toPoint(selection.end),
  }));
  const caret = toPoint(editor.selection.active);
  const draftDigest = sha256(text);
  const rangeDigest = sha256(points.slice(start, end).join(''));
  if (edit === null) {
    return {
      status: 'observed',
      character_count: count,
      caret_offset: caret,
      selections,
      text_sha256: draftDigest,
      range_sha256: rangeDigest,
      ...(request.include_text === true ? { text } : {}),
    };
  }
  const authorizedRange = edit?.mode === 'replace'
    ? edit.replace_authorized === true && start < end
    : edit?.replace_authorized === false && start === end &&
      (edit.mode === 'insert' || (edit.mode === 'append' && end === count));
  if (!authorizedRange || edit.expected_text_sha256 !== draftDigest ||
      edit.expected_range_sha256 !== rangeDigest || edit.expected_character_count !== count ||
      edit.expected_caret_offset !== caret || !Array.isArray(edit.expected_selections) ||
      edit.expected_selections.length !== selections.length ||
      !edit.expected_selections.every((selection, index) =>
        selection?.start_offset === selections[index].start_offset &&
        selection?.end_offset === selections[index].end_offset) ||
      typeof edit.text !== 'string' || !edit.text || /[\0\r]/.test(edit.text) ||
      (document.eol === vscode.EndOfLine.CRLF && edit.text.includes('\n'))) {
    return rejected;
  }
  const before = points.slice(0, start).join('');
  const selected = points.slice(start, end).join('');
  const result = before + edit.text + points.slice(end).join('');
  const range = new vscode.Range(document.positionAt(before.length), document.positionAt(before.length + selected.length));
  // positionAt can snap a CRLF boundary. Refuse a range VS Code cannot express exactly.
  if (document.offsetAt(range.start) !== before.length ||
      document.offsetAt(range.end) !== before.length + selected.length ||
      Buffer.byteLength(result) > maxTextBytes || Date.now() >= request.deadline_ms) {
    return rejected;
  }
  bound.retired = true;
  // TextEditor.edit is dispatched against this captured editor and VS Code
  // checks the document version again on the main thread before applying it.
  if (!await editor.edit(builder => builder.replace(range, edit.text))) return rejected;
  return !document.isClosed && document.getText() === result ? { status: 'committed' } : uncertain;
}

function serve(bound, socket) {
  if (binding !== bound || bound.sockets.size !== 0) {
    socket.destroy();
    return;
  }
  bound.sockets.add(socket);
  socket.setTimeout(5000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('close', () => bound.sockets.delete(socket));
  const chunks = [];
  let size = 0;
  socket.on('data', chunk => {
    size += chunk.length;
    if (size > maxFrameBytes) socket.destroy();
    else chunks.push(chunk);
  });
  socket.on('end', async () => {
    if (socket.destroyed) return;
    let response = rejected;
    try {
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      response = await handle(bound, request);
    } catch {
      response = bound.retired ? uncertain : rejected;
    }
    socket.end(JSON.stringify(response));
  });
}

function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand('codexEditorBuffer.bind', () => {
    closeBinding();
    const editor = vscode.window.activeTextEditor;
    const runtime = process.env.XDG_RUNTIME_DIR;
    if (!editor || !['file', 'untitled'].includes(editor.document.uri.scheme) ||
        editor.document.isClosed || !runtime || !path.isAbsolute(runtime)) {
      vscode.window.showErrorMessage('Codex needs an active file or untitled buffer and an XDG runtime directory.');
      return;
    }
    const id = randomBytes(16).toString('hex');
    const socketPath = path.join(runtime, `ccu-edit-${id}.sock`);
    try {
      const directory = lstatSync(runtime);
      if (!directory.isDirectory() || directory.uid !== process.getuid() ||
          (directory.mode & 0o077) !== 0 || Buffer.byteLength(socketPath) >= 108) {
        throw new Error('invalid runtime directory');
      }
    } catch {
      vscode.window.showErrorMessage('Codex cannot use this XDG runtime directory for the private editor socket.');
      return;
    }
    const bound = {
      editor, document: editor.document, version: editor.document.version,
      retired: false, sockets: new Set(),
    };
    bound.server = net.createServer({ allowHalfOpen: true }, socket => serve(bound, socket));
    bound.server.on('error', () => {
      if (binding !== bound) return;
      closeBinding();
      vscode.window.showErrorMessage('Codex could not open the private editor socket.');
    });
    binding = bound;
    bound.timer = setTimeout(() => { if (binding === bound) closeBinding(); }, 5 * 60_000);
    bound.server.listen(socketPath, () => {
      if (binding === bound) vscode.window.showInformationMessage(`Codex buffer ID ${id}`);
    });
  }));
}

exports.activate = activate;
exports.deactivate = closeBinding;
