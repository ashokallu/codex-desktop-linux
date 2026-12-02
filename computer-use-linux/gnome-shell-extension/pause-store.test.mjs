#!/usr/bin/env -S gjs -m

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    currentUnixUid,
    inspectPausePathState,
    loadClearedPauseRecord,
    loadTrustedPersistedPause,
    pausePathBlocksInput,
    persistPauseRecord,
    runtimePausePaths,
} from './pause-store.mjs';

const roots = [];
let assertions = 0;

function assert(condition, message) {
    assertions += 1;
    if (!condition)
        throw new Error(message);
}

function assertEqual(actual, expected, message) {
    assert(actual === expected,
        `${message}: expected ${expected}, received ${actual}`);
}

function assertDeepEqual(actual, expected, message) {
    assert(JSON.stringify(actual) === JSON.stringify(expected), message);
}

function newRuntimeRoot() {
    const path = GLib.dir_make_tmp('codex-pause-store-test-XXXXXX');
    if (GLib.chmod(path, 0o700) !== 0)
        throw new Error('could not secure test runtime root');
    roots.push(path);
    return path;
}

function ensureParent(root) {
    const {parent} = runtimePausePaths(root);
    if (GLib.mkdir(parent.get_path(), 0o700) !== 0 &&
        !parent.query_exists(null))
        throw new Error('could not create test pause parent');
    if (GLib.chmod(parent.get_path(), 0o700) !== 0)
        throw new Error('could not secure test pause parent');
    return parent;
}

function writePrivate(file, text, mode = 0o600) {
    const bytes = new TextEncoder().encode(text);
    const stream = file.create(Gio.FileCreateFlags.PRIVATE, null);
    try {
        const [ok, written] = stream.write_all(bytes, null);
        if (!ok || written !== bytes.length)
            throw new Error('test write was incomplete');
        stream.flush(null);
    } finally {
        stream.close(null);
    }
    if (GLib.chmod(file.get_path(), mode) !== 0)
        throw new Error('could not set test file mode');
}

function rewritePrivate(file, text, mode = 0o600) {
    try {
        file.delete(null);
    } catch (error) {
        if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            throw error;
    }
    writePrivate(file, text, mode);
}

function pause(overrides = {}) {
    return {
        schema_version: 1,
        pause_id: 'pause-test',
        reason: 'human_input_detected',
        purpose: 'pointer_click',
        created_at_wall_ms: 12345,
        session_marker: 'runtime-session',
        source_generation: 7,
        ...overrides,
    };
}

function entryMode(file) {
    const info = file.query_info(
        'unix::mode', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    return info.get_attribute_uint32('unix::mode') & 0o777;
}

function enumerateNames(directory) {
    const names = [];
    const enumerator = directory.enumerate_children(
        'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    try {
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());
    } finally {
        enumerator.close(null);
    }
    return names.sort();
}

function removeTree(file) {
    let info;
    try {
        info = file.query_info(
            'standard::type,standard::is-symlink',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null);
    } catch (error) {
        if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return;
        throw error;
    }
    if (!info.get_is_symlink() &&
        info.get_file_type() === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        try {
            let child;
            while ((child = enumerator.next_file(null)) !== null)
                removeTree(file.get_child(child.get_name()));
        } finally {
            enumerator.close(null);
        }
    }
    file.delete(null);
}

try {
    const uid = currentUnixUid();
    assertEqual(uid, Number(Gio.Credentials.new().get_unix_user()),
        'current UID must come from Gio.Credentials');

    {
        const root = newRuntimeRoot();
        assertEqual(inspectPausePathState(root), 'absent',
            'clean runtime must be absent');
        assertEqual(pausePathBlocksInput(root), false,
            'clean runtime must not block');
        assertEqual(loadTrustedPersistedPause(root), null,
            'clean runtime must not hydrate');
        assertEqual(inspectPausePathState(root, uid + 1), 'unsafe',
            'wrong expected owner must fail closed');
    }

    {
        const root = newRuntimeRoot();
        assertEqual(loadClearedPauseRecord(root), null,
            'clean runtime must not report a cleared pause');
        const paths = runtimePausePaths(root);
        ensureParent(root);
        const cleared = pause({pause_id: 'cleared-pause'});
        writePrivate(paths.cleared, JSON.stringify(cleared));
        assertDeepEqual(loadClearedPauseRecord(root), cleared,
            'owned cleared tombstone must be readable');
        assertEqual(loadClearedPauseRecord(root, uid + 1), null,
            'foreign cleared tombstone must not be trusted');
        assertEqual(inspectPausePathState(root), 'absent',
            'a cleared tombstone must not block input');
        rewritePrivate(paths.cleared, JSON.stringify(cleared), 0o644);
        assertEqual(loadClearedPauseRecord(root), null,
            'world readable cleared tombstone must not be trusted');
        rewritePrivate(paths.cleared, '{"schema_version":1}');
        assertEqual(loadClearedPauseRecord(root), null,
            'malformed cleared tombstone must not be trusted');
        rewritePrivate(paths.cleared, JSON.stringify(cleared));
        assertDeepEqual(loadClearedPauseRecord(root), cleared,
            'a rewritten cleared tombstone must be readable again');
    }

    {
        const root = newRuntimeRoot();
        const expected = pause();
        assertEqual(persistPauseRecord(root, expected).persisted, true,
            'atomic active publication must succeed');
        const paths = runtimePausePaths(root);
        assertEqual(entryMode(paths.parent), 0o700,
            'pause parent must be 0700');
        assertEqual(entryMode(paths.active), 0o600,
            'active pause must be 0600');
        assertDeepEqual(loadTrustedPersistedPause(root), expected,
            'trusted active pause must hydrate exactly');

        const replacement = pause({pause_id: 'must-not-replace'});
        assertEqual(persistPauseRecord(root, replacement).persisted, false,
            'different existing active pause is not claimed as this pause');
        assertDeepEqual(loadTrustedPersistedPause(root), expected,
            'publication must never overwrite active pause');
    }

    {
        const root = newRuntimeRoot();
        const expected = pause({pause_id: 'clearing-pause'});
        persistPauseRecord(root, expected);
        const paths = runtimePausePaths(root);
        if (GLib.rename(paths.active.get_path(), paths.clearing.get_path()) !== 0)
            throw new Error('could not create clearing test record');
        assertDeepEqual(loadTrustedPersistedPause(root), expected,
            'trusted clearing pause must hydrate exactly');
        const replacement = pause({pause_id: 'must-not-create-active'});
        assertEqual(persistPauseRecord(root, replacement).persisted, false,
            'different existing clearing pause is not claimed as this pause');
        assertEqual(paths.active.query_exists(null), false,
            'clearing pause must prevent active publication');
    }

    for (const targetName of ['active', 'clearing']) {
        const root = newRuntimeRoot();
        const expected = pause({pause_id: `expected-${targetName}`});
        const competing = pause({pause_id: `competing-${targetName}`});
        const paths = runtimePausePaths(root);
        const result = persistPauseRecord(root, expected, uid, {
            afterTempWrite() {
                writePrivate(paths[targetName], JSON.stringify(competing));
            },
        });
        assertEqual(result.persisted, false,
            `different racing ${targetName} pause must not be claimed`);
        assertDeepEqual(loadTrustedPersistedPause(root), competing,
            `different racing ${targetName} pause must remain untouched`);
    }

    for (const [name, prepare] of [
        ['runtime mode', root => GLib.chmod(root, 0o755)],
        ['parent mode', root => {
            const parent = ensureParent(root);
            GLib.chmod(parent.get_path(), 0o755);
        }],
        ['parent type', root => {
            const {parent} = runtimePausePaths(root);
            writePrivate(parent, 'not a directory');
        }],
        ['parent symlink', root => {
            const {parent} = runtimePausePaths(root);
            const target = Gio.File.new_for_path(
                GLib.build_filenamev([root, 'parent-target']));
            target.make_directory(null);
            GLib.chmod(target.get_path(), 0o700);
            parent.make_symbolic_link(target.get_path(), null);
        }],
        ['file mode', root => {
            const paths = runtimePausePaths(root);
            ensureParent(root);
            writePrivate(paths.active, JSON.stringify(pause()), 0o644);
        }],
        ['file type', root => {
            const paths = runtimePausePaths(root);
            ensureParent(root);
            GLib.mkdir(paths.active.get_path(), 0o700);
        }],
        ['symlink', root => {
            const paths = runtimePausePaths(root);
            ensureParent(root);
            const target = Gio.File.new_for_path(
                GLib.build_filenamev([root, 'pause-target.json']));
            writePrivate(target, JSON.stringify(pause()));
            paths.active.make_symbolic_link(target.get_path(), null);
        }],
    ]) {
        const root = newRuntimeRoot();
        prepare(root);
        assertEqual(inspectPausePathState(root), 'unsafe',
            `${name} must be unsafe`);
        assertEqual(loadTrustedPersistedPause(root), null,
            `${name} must not hydrate`);
    }

    for (const [name, content] of [
        ['corrupt', '{'],
        ['oversized', 'x'.repeat(4_097)],
    ]) {
        const root = newRuntimeRoot();
        const paths = runtimePausePaths(root);
        ensureParent(root);
        writePrivate(paths.active, content);
        assertEqual(inspectPausePathState(root), 'present',
            `${name} metadata remains path-present`);
        assertEqual(loadTrustedPersistedPause(root), null,
            `${name} content must not hydrate`);
        assertEqual(pausePathBlocksInput(root), true,
            `${name} content must remain fail-closed`);
    }

    {
        const root = newRuntimeRoot();
        const paths = runtimePausePaths(root);
        ensureParent(root);
        const content = JSON.stringify(pause());
        writePrivate(paths.active, content);
        writePrivate(paths.clearing, content);
        assertEqual(inspectPausePathState(root), 'present',
            'both records remain path-present');
        assertEqual(loadTrustedPersistedPause(root), null,
            'both active and clearing must not hydrate');
    }

    {
        const root = newRuntimeRoot();
        const result = persistPauseRecord(root, pause(), uid, {
            afterTempWrite() {
                throw new Error('simulated interruption before publication');
            },
        });
        const paths = runtimePausePaths(root);
        assertEqual(result.persisted, false,
            'interrupted publication must fail');
        assertEqual(paths.active.query_exists(null), false,
            'interrupted publication must leave no final active record');
        assertEqual(loadTrustedPersistedPause(root), null,
            'restart must not hydrate interrupted publication');
        assertDeepEqual(enumerateNames(paths.parent), [],
            'owned interrupted temp must be cleaned exactly');
    }

    {
        const root = newRuntimeRoot();
        const paths = runtimePausePaths(root);
        ensureParent(root);
        const partialTemp = paths.parent.get_child(
            '.computer-use-ui.pause.json.crash-leftover.tmp');
        writePrivate(partialTemp, '{');
        assertEqual(inspectPausePathState(root), 'absent',
            'partial temp must not become active state after restart');
        assertEqual(loadTrustedPersistedPause(root), null,
            'partial temp must never hydrate');
        assertEqual(paths.active.query_exists(null), false,
            'partial temp must not create an empty final record');
        assertEqual(persistPauseRecord(root, pause()).persisted, true,
            'ignored partial temp must not prevent safe publication');
        assertDeepEqual(loadTrustedPersistedPause(root), pause(),
            'later atomic publication must remain recoverable');
    }

    print(`pause-store GJS tests: PASS (${assertions} assertions)`);
} finally {
    for (const root of roots.reverse()) {
        try {
            removeTree(Gio.File.new_for_path(root));
        } catch (_) {
            // Private test roots are best-effort cleanup after assertion failure.
        }
    }
}
