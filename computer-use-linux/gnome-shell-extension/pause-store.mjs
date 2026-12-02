import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {validateHydratedPauseRecord} from './activity-policy.mjs';

export const PAUSE_DIRECTORY_NAME = 'codex-desktop';
export const PAUSE_FILE_NAME = 'computer-use-ui.pause.json';
export const PAUSE_CLEARING_FILE_NAME =
    'computer-use-ui.pause.clearing.json';
export const PAUSE_CLEARED_FILE_NAME =
    'computer-use-ui.pause.cleared.json';
export const MAX_PAUSE_RECORD_BYTES = 4_096;

export function currentUnixUid() {
    return Number(Gio.Credentials.new().get_unix_user());
}

export function runtimePausePaths(runtimeDirectory) {
    if (!runtimeDirectory || !GLib.path_is_absolute(runtimeDirectory))
        throw new Error('runtime directory is unavailable');
    const parentPath = GLib.build_filenamev([
        runtimeDirectory,
        PAUSE_DIRECTORY_NAME,
    ]);
    return {
        runtime: Gio.File.new_for_path(runtimeDirectory),
        parent: Gio.File.new_for_path(parentPath),
        active: Gio.File.new_for_path(GLib.build_filenamev([
            parentPath,
            PAUSE_FILE_NAME,
        ])),
        clearing: Gio.File.new_for_path(GLib.build_filenamev([
            parentPath,
            PAUSE_CLEARING_FILE_NAME,
        ])),
        cleared: Gio.File.new_for_path(GLib.build_filenamev([
            parentPath,
            PAUSE_CLEARED_FILE_NAME,
        ])),
    };
}

function queryEntryNoFollow(file) {
    try {
        const info = file.query_info(
            'standard::type,standard::is-symlink,unix::mode,unix::uid,' +
                'unix::inode,unix::device',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            null);
        return {status: 'present', info};
    } catch (error) {
        if (error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return {status: 'absent', info: null};
        return {status: 'unsafe', info: null};
    }
}

function isOwnedDirectory(entry, expectedUid, mode) {
    return entry.status === 'present' &&
        !entry.info.get_is_symlink() &&
        entry.info.get_file_type() === Gio.FileType.DIRECTORY &&
        entry.info.get_attribute_uint32('unix::uid') === expectedUid &&
        (entry.info.get_attribute_uint32('unix::mode') & 0o777) === mode;
}

function isOwnedPauseFile(entry, expectedUid) {
    return entry.status === 'present' &&
        !entry.info.get_is_symlink() &&
        entry.info.get_file_type() === Gio.FileType.REGULAR &&
        entry.info.get_attribute_uint32('unix::uid') === expectedUid &&
        (entry.info.get_attribute_uint32('unix::mode') & 0o777) === 0o600;
}

export function inspectPausePathState(
    runtimeDirectory, expectedUid = currentUnixUid()) {
    try {
        const paths = runtimePausePaths(runtimeDirectory);
        const runtime = queryEntryNoFollow(paths.runtime);
        if (!isOwnedDirectory(runtime, expectedUid, 0o700))
            return 'unsafe';
        const parent = queryEntryNoFollow(paths.parent);
        if (parent.status === 'absent')
            return 'absent';
        if (!isOwnedDirectory(parent, expectedUid, 0o700))
            return 'unsafe';
        const active = queryEntryNoFollow(paths.active);
        const clearing = queryEntryNoFollow(paths.clearing);
        if (active.status === 'unsafe' || clearing.status === 'unsafe')
            return 'unsafe';
        for (const entry of [active, clearing]) {
            if (entry.status === 'present' &&
                !isOwnedPauseFile(entry, expectedUid))
                return 'unsafe';
        }
        return active.status === 'present' || clearing.status === 'present'
            ? 'present'
            : 'absent';
    } catch (_) {
        return 'unsafe';
    }
}

export function pausePathBlocksInput(
    runtimeDirectory, expectedUid = currentUnixUid()) {
    return inspectPausePathState(runtimeDirectory, expectedUid) !== 'absent';
}

function trustedPauseCandidate(runtimeDirectory, expectedUid) {
    if (inspectPausePathState(runtimeDirectory, expectedUid) !== 'present')
        return null;
    try {
        const paths = runtimePausePaths(runtimeDirectory);
        const entries = [paths.active, paths.clearing]
            .map(file => ({file, entry: queryEntryNoFollow(file)}))
            .filter(candidate => candidate.entry.status === 'present');
        if (entries.length !== 1 ||
            !isOwnedPauseFile(entries[0].entry, expectedUid))
            return null;
        return entries[0];
    } catch (_) {
        return null;
    }
}

export function loadTrustedPersistedPause(
    runtimeDirectory, expectedUid = currentUnixUid()) {
    const candidate = trustedPauseCandidate(runtimeDirectory, expectedUid);
    if (!candidate)
        return null;
    return readTrustedPauseFile(
        candidate.file, candidate.entry, expectedUid);
}

// The cleared tombstone is the record the backend retired by renaming the
// active pause into place. It is not a pending pause and never blocks input;
// it only names the pause that was cleared so an orphaned takeover latch can
// be released. A tombstone that is absent, foreign or unreadable is ignored.
export function loadClearedPauseRecord(
    runtimeDirectory, expectedUid = currentUnixUid()) {
    try {
        const paths = runtimePausePaths(runtimeDirectory);
        const parent = queryEntryNoFollow(paths.parent);
        if (!isOwnedDirectory(parent, expectedUid, 0o700))
            return null;
        const entry = queryEntryNoFollow(paths.cleared);
        if (entry.status !== 'present' || !isOwnedPauseFile(entry, expectedUid))
            return null;
        return readTrustedPauseFile(paths.cleared, entry, expectedUid);
    } catch (_) {
        return null;
    }
}

function readTrustedPauseFile(file, beforeEntry, expectedUid) {
    let stream = null;
    try {
        stream = file.read(null);
        const opened = stream.query_info(
            'standard::type,unix::mode,unix::uid,unix::inode,unix::device',
            null);
        const before = beforeEntry.info;
        if (opened.get_file_type() !== Gio.FileType.REGULAR ||
            opened.get_attribute_uint32('unix::uid') !== expectedUid ||
            (opened.get_attribute_uint32('unix::mode') & 0o777) !== 0o600 ||
            opened.get_attribute_uint64('unix::inode') !==
                before.get_attribute_uint64('unix::inode') ||
            opened.get_attribute_uint32('unix::device') !==
                before.get_attribute_uint32('unix::device'))
            return null;
        const bytes = stream.read_bytes(MAX_PAUSE_RECORD_BYTES + 1, null);
        if (bytes.get_size() > MAX_PAUSE_RECORD_BYTES ||
            stream.read_bytes(1, null).get_size() !== 0)
            return null;
        const text = new TextDecoder('utf-8', {fatal: true})
            .decode(bytes.get_data());
        const after = queryEntryNoFollow(file);
        if (!isOwnedPauseFile(after, expectedUid) ||
            after.info.get_attribute_uint64('unix::inode') !==
                before.get_attribute_uint64('unix::inode') ||
            after.info.get_attribute_uint32('unix::device') !==
                before.get_attribute_uint32('unix::device'))
            return null;
        return validateHydratedPauseRecord(JSON.parse(text));
    } catch (_) {
        return null;
    } finally {
        try {
            stream?.close(null);
        } catch (_) {
            // The existing pause remains fail-closed after a read-only failure.
        }
    }
}

function fsyncStream(stream) {
    const descriptor =
        Gio.FileDescriptorBased.prototype.get_fd.call(stream);
    if (!Number.isInteger(descriptor) || descriptor < 0 ||
        GLib.fsync(descriptor) !== 0)
        throw new Error('file sync failed');
}

function fsyncDirectory(directory) {
    const path = directory.get_path();
    if (!path)
        throw new Error('directory path is unavailable');
    const descriptor = GLib.open(path, 0, 0);
    if (descriptor < 0)
        throw new Error('directory open failed');
    try {
        if (GLib.fsync(descriptor) !== 0)
            throw new Error('directory sync failed');
    } finally {
        GLib.close(descriptor);
    }
}

function sameEntryIdentity(left, right) {
    return left.get_attribute_uint64('unix::inode') ===
            right.get_attribute_uint64('unix::inode') &&
        left.get_attribute_uint32('unix::device') ===
            right.get_attribute_uint32('unix::device');
}

function cleanupExactTemp(temp, identity, expectedUid) {
    if (!temp || !identity)
        return;
    const entry = queryEntryNoFollow(temp);
    if (!isOwnedPauseFile(entry, expectedUid) ||
        !sameEntryIdentity(entry.info, identity))
        return;
    try {
        temp.delete(null);
    } catch (_) {
        // Leaving an exact private temp is safe; startup ignores temp files.
    }
}

function ensurePrivatePauseDirectory(directory, expectedUid) {
    const initial = queryEntryNoFollow(directory);
    if (initial.status === 'absent') {
        const path = directory.get_path();
        if (!path || (GLib.mkdir(path, 0o700) !== 0 &&
            queryEntryNoFollow(directory).status === 'absent'))
            throw new Error('pause directory could not be created');
    }
    const info = queryEntryNoFollow(directory);
    if (!isOwnedDirectory(info, expectedUid, 0o700))
        throw new Error('pause directory is unsafe');
}

export function persistPauseRecord(
    runtimeDirectory, payload, expectedUid = currentUnixUid(), options = {}) {
    let paths;
    let temp = null;
    let tempIdentity = null;
    let published = false;
    try {
        const normalizedPayload = validateHydratedPauseRecord(payload);
        paths = runtimePausePaths(runtimeDirectory);
        const initialState = inspectPausePathState(
            runtimeDirectory, expectedUid);
        if (initialState === 'present') {
            const existing = loadTrustedPersistedPause(
                runtimeDirectory, expectedUid);
            return {persisted: existing !== null &&
                JSON.stringify(existing) === JSON.stringify(normalizedPayload)};
        }
        if (initialState !== 'absent')
            return {persisted: false};
        ensurePrivatePauseDirectory(paths.parent, expectedUid);
        const postDirectoryState = inspectPausePathState(
            runtimeDirectory, expectedUid);
        if (postDirectoryState === 'present') {
            const existing = loadTrustedPersistedPause(
                runtimeDirectory, expectedUid);
            return {persisted: existing !== null &&
                JSON.stringify(existing) === JSON.stringify(normalizedPayload)};
        }
        if (postDirectoryState !== 'absent')
            return {persisted: false};

        temp = paths.parent.get_child(
            `.${PAUSE_FILE_NAME}.${GLib.uuid_string_random()}.tmp`);
        const stream = temp.create(Gio.FileCreateFlags.PRIVATE, null);
        const openedTemp = stream.query_info(
            'standard::type,unix::mode,unix::uid,unix::inode,unix::device',
            null);
        if (openedTemp.get_file_type() !== Gio.FileType.REGULAR ||
            openedTemp.get_attribute_uint32('unix::uid') !== expectedUid ||
            (openedTemp.get_attribute_uint32('unix::mode') & 0o777) !== 0o600)
            throw new Error('temporary pause file is unsafe');
        tempIdentity = openedTemp;
        let writeComplete = false;
        try {
            const bytes = new TextEncoder().encode(
                JSON.stringify(normalizedPayload));
            const [ok, bytesWritten] = stream.write_all(bytes, null);
            writeComplete = ok && bytesWritten === bytes.length;
            stream.flush(null);
            fsyncStream(stream);
        } finally {
            stream.close(null);
        }
        if (!writeComplete)
            return {persisted: false};
        const verifiedTemp = queryEntryNoFollow(temp);
        if (!isOwnedPauseFile(verifiedTemp, expectedUid))
            return {persisted: false};
        if (!sameEntryIdentity(verifiedTemp.info, tempIdentity))
            return {persisted: false};
        const validatedTemp = readTrustedPauseFile(
            temp, verifiedTemp, expectedUid);
        if (!validatedTemp ||
            JSON.stringify(validatedTemp) !== JSON.stringify(normalizedPayload))
            return {persisted: false};
        options.afterTempWrite?.(temp.get_path());
        if (queryEntryNoFollow(paths.active).status !== 'absent' ||
            queryEntryNoFollow(paths.clearing).status !== 'absent') {
            const existing = loadTrustedPersistedPause(
                runtimeDirectory, expectedUid);
            return {persisted: existing !== null &&
                JSON.stringify(existing) === JSON.stringify(normalizedPayload)};
        }
        temp.move(paths.active, Gio.FileCopyFlags.NONE, null, null);
        published = true;
        const validatedFinal = loadTrustedPersistedPause(
            runtimeDirectory, expectedUid);
        if (!validatedFinal ||
            JSON.stringify(validatedFinal) !== JSON.stringify(normalizedPayload))
            return {persisted: false};
        fsyncDirectory(paths.parent);
        return {persisted: true};
    } catch (_) {
        if (published)
            return {persisted: false};
        if (paths && inspectPausePathState(
            runtimeDirectory, expectedUid) === 'present') {
            const existing = loadTrustedPersistedPause(
                runtimeDirectory, expectedUid);
            return {persisted: existing !== null &&
                JSON.stringify(existing) === JSON.stringify(normalizedPayload)};
        }
        return {persisted: false};
    } finally {
        if (!published)
            cleanupExactTemp(temp, tempIdentity, expectedUid);
    }
}
