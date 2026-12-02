"""Optional user-bound Sublime Text adapter for Computer Use."""

import hashlib
import json
import os
import secrets
import socket
import stat
import threading
import time

import sublime
import sublime_plugin


MAX_TEXT_BYTES = 1024 * 1024
MAX_FRAME_BYTES = 8 * MAX_TEXT_BYTES
REJECTED = {"status": "rejected"}
UNKNOWN = {"status": "unknown"}
binding = None


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def can_read(bound, request):
    view = bound.view
    window = view.window()
    active_window = sublime.active_window()
    active_view = window.active_view() if window else None
    return (
        binding is bound and not bound.retired
        and request.get("version") == 1 and request.get("provider") == "sublime"
        and time.time() * 1000 < request["deadline_ms"]
        and view.is_valid() and not view.is_loading() and not view.is_read_only()
        and window and active_window and active_window.id() == window.id()
        and active_view and active_view.id() == view.id()
        and view.buffer_id() == bound.buffer_id and view.change_count() == bound.version
    )


def handle(bound, request, edit_token=None):
    if not can_read(bound, request):
        return REJECTED
    view = bound.view
    if view.size() > MAX_TEXT_BYTES or len(view.sel()) != 1:
        return REJECTED
    text = view.substr(sublime.Region(0, view.size()))
    count = len(text)
    # A range is measured in Unicode scalar values by the host. A build that
    # reports any other units for this document must refuse the request.
    if count != view.size() or len(text.encode("utf-8")) > MAX_TEXT_BYTES:
        return REJECTED
    start, end = request["range_start"], request["range_end"]
    if type(start) is not int or type(end) is not int or not 0 <= start <= end <= count:
        return REJECTED
    selection = view.sel()[0]
    caret = selection.b
    selections = [] if selection.empty() else [
        {"start_offset": selection.begin(), "end_offset": selection.end()}
    ]
    baseline = {
        "text_sha256": digest(text),
        "range_sha256": digest(text[start:end]),
        "character_count": count,
        "caret_offset": caret,
        "selections": selections,
    }
    edit = request["edit"]
    if edit is None:
        if request["include_text"]:
            if count > request["max_characters"]:
                return REJECTED
            baseline["text"] = text
        return {"status": "observed", **baseline}
    if edit_token is None or any(edit.get("expected_" + key) != value for key, value in baseline.items()):
        return REJECTED
    mode = edit["mode"]
    authorized = (
        edit["replace_authorized"] is True and start < end if mode == "replace"
        else edit["replace_authorized"] is False and start == end
        and (mode == "insert" or (mode == "append" and end == count))
    )
    replacement = edit["text"]
    if not authorized or not isinstance(replacement, str) or not replacement or "\0" in replacement or "\r" in replacement:
        return REJECTED
    result = text[:start] + replacement + text[end:]
    if len(result.encode("utf-8")) > MAX_TEXT_BYTES or not can_read(bound, request):
        return REJECTED
    bound.retired = True
    view.replace(edit_token, sublime.Region(start, end), replacement)
    return (
        {"status": "committed"}
        if view.size() == len(result) and view.substr(sublime.Region(0, view.size())) == result
        else UNKNOWN
    )


class Binding:
    def __init__(self, view, path):
        self.view = view
        self.buffer_id = view.buffer_id()
        self.version = view.change_count()
        self.retired = False
        self.pending = None
        self.reply = None
        self.path = path
        self.stopped = threading.Event()
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            self.listener.bind(path)
            identity = os.lstat(path)
            self.socket_identity = (identity.st_dev, identity.st_ino)
            self.listener.settimeout(0.25)
            self.listener.listen(1)
        except OSError:
            self.close()
            raise

    def close(self):
        self.stopped.set()
        self.listener.close()
        try:
            identity = os.lstat(self.path)
            if stat.S_ISSOCK(identity.st_mode) and (identity.st_dev, identity.st_ino) == getattr(self, "socket_identity", None):
                os.unlink(self.path)
        except OSError:
            pass

    def serve(self):
        while not self.stopped.is_set():
            try:
                peer, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            with peer:
                try:
                    peer.settimeout(5)
                    frame = bytearray()
                    deadline = time.monotonic() + 5
                    while len(frame) <= MAX_FRAME_BYTES and time.monotonic() < deadline:
                        chunk = peer.recv(65536)
                        if not chunk:
                            request = json.loads(frame.decode("utf-8"))
                            response = self.dispatch(request)
                            peer.sendall(json.dumps(response, ensure_ascii=False).encode("utf-8"))
                            break
                        frame.extend(chunk)
                except (OSError, ValueError):
                    pass

    def dispatch(self, request):
        completed = threading.Event()
        response = REJECTED

        def on_editor_thread():
            nonlocal response
            try:
                if not isinstance(request, dict):
                    return
                if request.get("edit") is None:
                    response = handle(self, request)
                elif can_read(self, request):
                    self.pending = request
                    self.reply = REJECTED
                    self.view.run_command("codex_apply_bound_buffer")
                    response = self.reply
            except Exception:
                response = UNKNOWN if self.retired else REJECTED
            finally:
                self.pending = None
                self.reply = None
                completed.set()

        sublime.set_timeout(on_editor_thread, 0)
        return response if completed.wait(4) else UNKNOWN


class CodexApplyBoundBufferCommand(sublime_plugin.TextCommand):
    def run(self, edit):
        bound = binding
        if bound and bound.pending and bound.view.id() == self.view.id():
            bound.reply = handle(bound, bound.pending, edit)


class CodexBindCurrentEditorBufferCommand(sublime_plugin.TextCommand):
    def run(self, edit):
        global binding
        plugin_unloaded()
        view = self.view
        window = view.window()
        if not window or view.id() not in [candidate.id() for candidate in window.views()]:
            sublime.status_message("Codex needs a file or untitled buffer in the editor.")
            return
        runtime = os.environ.get("XDG_RUNTIME_DIR", "")
        identifier = secrets.token_hex(16)
        path = os.path.join(runtime, "ccu-edit-" + identifier + ".sock")
        try:
            directory = os.lstat(runtime)
            if (not os.path.isabs(runtime) or not stat.S_ISDIR(directory.st_mode)
                    or directory.st_uid != os.getuid() or directory.st_mode & 0o077
                    or len(os.fsencode(path)) >= 108):
                raise OSError("invalid runtime directory")
            bound = Binding(view, path)
        except OSError:
            sublime.status_message("Codex could not open the private editor socket.")
            return
        binding = bound
        threading.Thread(target=bound.serve, daemon=True).start()
        sublime.set_timeout(lambda: plugin_unloaded() if binding is bound else None, 5 * 60_000)
        sublime.status_message("Codex buffer ID " + identifier)


def plugin_unloaded():
    global binding
    bound = binding
    binding = None
    if bound:
        bound.close()
