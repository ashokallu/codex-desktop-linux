/*
 * FR-6 native task inbox lab.
 *
 * This is an isolated, provider-free model used to exercise the accepted
 * destination-owned inbox semantics. It is not imported by production feature
 * code and does not read or write the shared native task plane. The journal is
 * disposable lab state under the caller's private disk-backed test root.
 * Caller identities and authorization are supplied by the lab fixture, not
 * authenticated by this module. A lock left by a crashed process is held for
 * reconciliation; its age alone never authorizes removal.
 */
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

const SCHEMA_VERSION = 1;
const DEFAULT_LIMITS = Object.freeze({
  maxPayloadBytes: 64 * 1024,
  maxCorrelationBytes: 256,
  maxIdentifierBytes: 256,
  maxDeliveryIdBytes: 128,
  maxMessagesPerInbox: 128,
  maxJournalBytes: 16 * 1024 * 1024,
  maxWaitMs: 120_000,
  maxWaiters: 128,
  lockWaitMs: 5_000,
});

const DEFAULT_AUTHORIZATION = Object.freeze({
  canSend: ({ actorTaskId, senderTaskId }) => actorTaskId === senderTaskId,
  canReadInbox: ({ actorTaskId, destinationTaskId }) => actorTaskId === destinationTaskId,
  canReadDelivery: ({ actorTaskId, delivery }) =>
    actorTaskId === delivery.senderTaskId || actorTaskId === delivery.destinationTaskId,
  canAcknowledge: ({ actorTaskId, delivery }) => actorTaskId === delivery.destinationTaskId,
});

function labError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireString(value, label, maxBytes) {
  if (typeof value !== "string" || value.length === 0) {
    throw labError("INVALID_ARGUMENT", `${label} must be a non-empty string`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw labError("INVALID_ARGUMENT", `${label} exceeds ${maxBytes} UTF-8 bytes`);
  }
  return value;
}

function requireCorrelation(value, maxBytes) {
  if (value == null) return null;
  return requireString(value, "correlationId", maxBytes);
}

function requireTimeout(value, maxWaitMs) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maxWaitMs) {
    throw labError("INVALID_ARGUMENT", `timeoutMs must be an integer from 0 to ${maxWaitMs}`);
  }
  return value;
}

function destinationKey(destinationTaskId) {
  return createHash("sha256").update(destinationTaskId, "utf8").digest("hex");
}

export function labDestinationDirectory(rootDir, destinationTaskId) {
  return path.join(rootDir, "destinations", destinationKey(destinationTaskId));
}

export function labJournalPath(rootDir, destinationTaskId) {
  return path.join(labDestinationDirectory(rootDir, destinationTaskId), "journal.jsonl");
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function assertPrivateDirectory(directory, label) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0) {
    throw labError("INSECURE_LAB_STATE", `${label} must be a private, same-owner directory`);
  }
}

function assertPrivateFile(file, label) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw labError("INSECURE_LAB_STATE", `${label} must be a private, same-owner file`);
  }
}

function openPrivateFile(file, flags, label) {
  const fd = fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    assertPrivateFile(file, label);
    const opened = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    if (!opened.isFile() || opened.uid !== process.getuid() || opened.nlink !== 1 ||
        (opened.mode & 0o077) !== 0 || opened.dev !== named.dev || opened.ino !== named.ino) {
      throw labError("INSECURE_LAB_STATE", `${label} changed while opening`);
    }
    return { fd, stat: opened };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export class InboxLab {
  #rootDir;
  #authorization;
  #limits;
  #events = new EventEmitter();
  #waiters = new Set();
  #tails = new Map();
  #closed = false;

  constructor({ rootDir, authorization = DEFAULT_AUTHORIZATION, limits = {} }) {
    if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) {
      throw labError("INVALID_ARGUMENT", "rootDir must be an absolute path");
    }
    this.#rootDir = path.normalize(rootDir);
    if (this.#rootDir !== rootDir) {
      throw labError("INVALID_ARGUMENT", "rootDir must be normalized");
    }
    assertPrivateDirectory(this.#rootDir, "rootDir");
    this.#authorization = { ...DEFAULT_AUTHORIZATION, ...authorization };
    for (const name of ["canSend", "canReadInbox", "canReadDelivery", "canAcknowledge"]) {
      if (typeof this.#authorization[name] !== "function") {
        throw labError("INVALID_ARGUMENT", `authorization.${name} must be a function`);
      }
    }
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
    for (const [name, value] of Object.entries(this.#limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw labError("INVALID_ARGUMENT", `limits.${name} must be a positive integer`);
      }
    }
    this.#events.setMaxListeners(this.#limits.maxWaiters);
  }

  get rootDir() {
    return this.#rootDir;
  }

  async enqueue({
    actorTaskId,
    senderTaskId,
    destinationTaskId,
    turnId,
    correlationId = null,
    payload,
    deliveryId = null,
  }) {
    this.#assertOpen();
    const actor = requireString(actorTaskId, "actorTaskId", this.#limits.maxIdentifierBytes);
    const sender = requireString(senderTaskId, "senderTaskId", this.#limits.maxIdentifierBytes);
    const destination = requireString(destinationTaskId, "destinationTaskId", this.#limits.maxIdentifierBytes);
    const turn = requireString(turnId, "turnId", this.#limits.maxIdentifierBytes);
    const correlation = requireCorrelation(correlationId, this.#limits.maxCorrelationBytes);
    const body = requireString(payload, "payload", this.#limits.maxPayloadBytes);
    const id = deliveryId == null
      ? this.#newDeliveryId(turn)
      : requireString(deliveryId, "deliveryId", this.#limits.maxDeliveryIdBytes);
    if (id === turn) {
      throw labError("INVALID_DELIVERY_ID", "deliveryId must be distinct from turnId");
    }
    if (actor !== sender) throw labError("UNAUTHORIZED", "sender does not match the authenticated fixture actor");
    const context = { actorTaskId: actor, senderTaskId: sender, destinationTaskId: destination,
      correlationId: correlation };
    this.#authorize(this.#authorization.canSend, context);
    return this.#withDestination(destination, async () => {
      this.#authorize(this.#authorization.canSend, context);
      const state = this.#load(destination);
      const existing = state.byId.get(id);
      if (existing != null) {
        if (existing.senderTaskId !== sender ||
            existing.destinationTaskId !== destination ||
            existing.turnId !== turn ||
            existing.correlationId !== correlation ||
            existing.payload !== body) {
          throw labError("DELIVERY_ID_CONFLICT", "deliveryId is already bound to different content");
        }
        this.#confirmJournal(destination);
        return { ...this.#project(state, existing), duplicate: true };
      }
      if (state.deliveries.length >= this.#limits.maxMessagesPerInbox) {
        throw labError("INBOX_FULL", "destination inbox reached its bounded capacity");
      }
      const delivery = {
        type: "delivery",
        schemaVersion: SCHEMA_VERSION,
        deliveryId: id,
        senderTaskId: sender,
        destinationTaskId: destination,
        turnId: turn,
        correlationId: correlation,
        payload: body,
        sequence: state.nextSequence,
        createdAt: new Date().toISOString(),
      };
      this.#append(destination, delivery);
      state.deliveries.push(delivery);
      state.byId.set(id, delivery);
      state.nextSequence += 1;
      this.#events.emit(destinationKey(destination), delivery);
      return { ...this.#project(state, delivery), duplicate: false };
    });
  }

  async readInbox({ actorTaskId, destinationTaskId }) {
    this.#assertOpen();
    const actor = requireString(actorTaskId, "actorTaskId", this.#limits.maxIdentifierBytes);
    const destination = requireString(destinationTaskId, "destinationTaskId", this.#limits.maxIdentifierBytes);
    this.#authorize(this.#authorization.canReadInbox, {
      actorTaskId: actor,
      destinationTaskId: destination,
    });
    return this.#withDestination(destination, async () => {
      this.#authorize(this.#authorization.canReadInbox, { actorTaskId: actor, destinationTaskId: destination });
      const state = this.#load(destination);
      return {
        destinationTaskId: destination,
        unreadCount: state.deliveries.filter((delivery) => !state.acks.has(delivery.deliveryId)).length,
        deliveries: state.deliveries.map((delivery) => this.#project(state, delivery)),
      };
    });
  }

  async readDelivery({ actorTaskId, destinationTaskId, deliveryId }) {
    this.#assertOpen();
    const actor = requireString(actorTaskId, "actorTaskId", this.#limits.maxIdentifierBytes);
    const destination = requireString(destinationTaskId, "destinationTaskId", this.#limits.maxIdentifierBytes);
    const id = requireString(deliveryId, "deliveryId", this.#limits.maxDeliveryIdBytes);
    return this.#withDestination(destination, async () => {
      const state = this.#load(destination);
      const delivery = state.byId.get(id);
      if (delivery == null) {
        if (actor !== destination) throw labError("UNAUTHORIZED", "delivery is not visible to this task");
        throw labError("DELIVERY_NOT_FOUND", "delivery does not exist in this destination inbox");
      }
      this.#authorize(this.#authorization.canReadDelivery, { actorTaskId: actor, delivery });
      return this.#project(state, delivery);
    });
  }

  async acknowledge({ actorTaskId, destinationTaskId, deliveryId }) {
    this.#assertOpen();
    const actor = requireString(actorTaskId, "actorTaskId", this.#limits.maxIdentifierBytes);
    const destination = requireString(destinationTaskId, "destinationTaskId", this.#limits.maxIdentifierBytes);
    const id = requireString(deliveryId, "deliveryId", this.#limits.maxDeliveryIdBytes);
    return this.#withDestination(destination, async () => {
      const state = this.#load(destination);
      const delivery = state.byId.get(id);
      if (delivery == null) {
        if (actor !== destination) throw labError("UNAUTHORIZED", "delivery is not visible to this task");
        throw labError("DELIVERY_NOT_FOUND", "delivery does not exist in this destination inbox");
      }
      this.#authorize(this.#authorization.canAcknowledge, { actorTaskId: actor, delivery });
      const existing = state.acks.get(id);
      if (existing != null) {
        this.#confirmJournal(destination);
        return {
          deliveryId: id,
          acknowledgedAt: existing.acknowledgedAt,
          duplicate: true,
          unread: false,
        };
      }
      const ack = {
        type: "ack",
        schemaVersion: SCHEMA_VERSION,
        destinationTaskId: destination,
        deliveryId: id,
        acknowledgedBy: actor,
        acknowledgedAt: new Date().toISOString(),
      };
      this.#append(destination, ack);
      state.acks.set(id, ack);
      return {
        deliveryId: id,
        acknowledgedAt: ack.acknowledgedAt,
        duplicate: false,
        unread: false,
      };
    });
  }

  async waitForDelivery({
    actorTaskId,
    destinationTaskId,
    correlationId,
    senderTaskId = null,
    timeoutMs = 1_000,
  }) {
    this.#assertOpen();
    const actor = requireString(actorTaskId, "actorTaskId", this.#limits.maxIdentifierBytes);
    const destination = requireString(destinationTaskId, "destinationTaskId", this.#limits.maxIdentifierBytes);
    const correlation = requireCorrelation(correlationId, this.#limits.maxCorrelationBytes);
    if (correlation == null) {
      throw labError("INVALID_ARGUMENT", "correlationId is required for a filtered wait");
    }
    const sender = senderTaskId == null
      ? null
      : requireString(senderTaskId, "senderTaskId", this.#limits.maxIdentifierBytes);
    const timeout = requireTimeout(timeoutMs, this.#limits.maxWaitMs);
    this.#authorize(this.#authorization.canReadInbox, {
      actorTaskId: actor,
      destinationTaskId: destination,
    });
    const key = destinationKey(destination);
    const match = () => this.#withDestination(destination, async () => {
      this.#authorize(this.#authorization.canReadInbox, { actorTaskId: actor, destinationTaskId: destination });
      const state = this.#load(destination);
      const delivery = state.deliveries.find((candidate) =>
        candidate.correlationId === correlation &&
        (sender == null || candidate.senderTaskId === sender) &&
        !state.acks.has(candidate.deliveryId));
      return delivery == null ? null : this.#project(state, delivery);
    });
    const existing = await match();
    this.#assertOpen();
    this.#authorize(this.#authorization.canReadInbox, { actorTaskId: actor, destinationTaskId: destination });
    if (existing != null) return { timedOut: false, delivery: existing };
    if (timeout === 0) return { timedOut: true, delivery: null };
    if (this.#waiters.size >= this.#limits.maxWaiters) {
      throw labError("INBOX_BUSY", "too many inbox waiters");
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let pollTimer = null;
      let checking = false;
      let waiter = null;
      const cleanup = () => {
        if (timer != null) clearTimeout(timer);
        if (pollTimer != null) clearInterval(pollTimer);
        this.#events.off(key, listener);
        if (waiter != null) this.#waiters.delete(waiter);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const listener = () => {
        if (settled || checking) return;
        checking = true;
        void match().then((found) => {
          this.#authorize(this.#authorization.canReadInbox, { actorTaskId: actor, destinationTaskId: destination });
          if (found != null) finish({ timedOut: false, delivery: found });
        }).catch(fail).finally(() => { checking = false; });
      };
      waiter = { fail };
      this.#waiters.add(waiter);
      this.#events.on(key, listener);
      timer = setTimeout(() => finish({ timedOut: true, delivery: null }), timeout);
      // A second instance has its own event emitter, so bounded polling is also
      // needed. It does not consume or acknowledge a delivery.
      pollTimer = setInterval(listener, Math.min(25, timeout));
      listener();
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const error = labError("LAB_CLOSED", "inbox lab is closed");
    for (const waiter of [...this.#waiters]) waiter.fail(error);
    this.#waiters.clear();
    this.#events.removeAllListeners();
  }

  #assertOpen() {
    if (this.#closed) throw labError("LAB_CLOSED", "inbox lab is closed");
  }

  #newDeliveryId(turnId) {
    for (;;) {
      const id = randomUUID();
      if (id !== turnId) return id;
    }
  }

  #authorize(predicate, context) {
    let allowed = false;
    try {
      allowed = predicate(context) === true;
    } catch {
      allowed = false;
    }
    if (!allowed) throw labError("UNAUTHORIZED", "operation is not authorized");
  }

  #project(state, delivery) {
    const ack = state.acks.get(delivery.deliveryId) ?? null;
    return {
      deliveryId: delivery.deliveryId,
      senderTaskId: delivery.senderTaskId,
      destinationTaskId: delivery.destinationTaskId,
      turnId: delivery.turnId,
      correlationId: delivery.correlationId,
      payload: delivery.payload,
      sequence: delivery.sequence,
      createdAt: delivery.createdAt,
      unread: ack == null,
      acknowledgedAt: ack?.acknowledgedAt ?? null,
      acknowledgedBy: ack?.acknowledgedBy ?? null,
    };
  }

  async #withDestination(destinationTaskId, operation) {
    this.#assertOpen();
    const key = destinationKey(destinationTaskId);
    this.#ensureDestinationDirectory(destinationTaskId);
    return this.#serialize(key, () => this.#withFileLock(destinationTaskId, async () => {
      this.#assertOpen();
      this.#ensureDestinationMetadata(destinationTaskId);
      return operation();
    }));
  }

  async #serialize(key, operation) {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.#tails.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }

  async #withFileLock(destinationTaskId, operation) {
    const directory = labDestinationDirectory(this.#rootDir, destinationTaskId);
    const lockDirectory = path.join(directory, "lock");
    const deadline = process.hrtime.bigint() + BigInt(this.#limits.lockWaitMs) * 1_000_000n;
    let acquired;
    let lockFd;
    for (;;) {
      this.#assertOpen();
      try {
        fs.mkdirSync(lockDirectory, { mode: 0o700 });
        assertPrivateDirectory(lockDirectory, "inbox lock");
        lockFd = fs.openSync(lockDirectory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        try {
          acquired = fs.fstatSync(lockFd);
          const named = fs.lstatSync(lockDirectory);
          if (acquired.dev !== named.dev || acquired.ino !== named.ino) {
            throw labError("INBOX_LOCK_CHANGED", "destination inbox lock changed while acquiring it");
          }
        } catch (error) {
          fs.closeSync(lockFd);
          throw error;
        }
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        try {
          assertPrivateDirectory(lockDirectory, "inbox lock");
        } catch (statError) {
          if (statError?.code === "ENOENT") continue;
          throw statError;
        }
        if (process.hrtime.bigint() >= deadline) {
          throw labError("INBOX_BUSY", "destination inbox lock is held by another lab process");
        }
        await delay(5);
      }
    }
    let result;
    let failure = null;
    try {
      result = await operation();
    } catch (error) {
      failure = error;
    }
    try {
      const current = fs.lstatSync(lockDirectory);
      if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== acquired.uid ||
          (current.mode & 0o077) !== 0 || current.dev !== acquired.dev || current.ino !== acquired.ino) {
        throw labError("INBOX_LOCK_CHANGED", "destination inbox lock changed while held");
      }
      fs.rmdirSync(lockDirectory);
    } catch (error) {
      const changed = error?.code === "ENOENT"
        ? labError("INBOX_LOCK_CHANGED", "destination inbox lock disappeared while held")
        : error;
      if (failure != null) changed.cause = failure;
      failure = changed;
    } finally {
      fs.closeSync(lockFd);
    }
    if (failure != null) throw failure;
    return result;
  }

  #ensureDestinationDirectory(destinationTaskId) {
    const directory = labDestinationDirectory(this.#rootDir, destinationTaskId);
    const container = path.dirname(directory);
    for (const [item, parent] of [[container, this.#rootDir], [directory, container]]) {
      try {
        fs.mkdirSync(item, { mode: 0o700 });
        syncDirectory(parent);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      assertPrivateDirectory(item, "inbox directory");
    }
    assertPrivateDirectory(directory, "destination directory");
  }

  #ensureDestinationMetadata(destinationTaskId) {
    const directory = labDestinationDirectory(this.#rootDir, destinationTaskId);
    const metadataPath = path.join(directory, "destination.json");
    const expected = JSON.stringify({ schemaVersion: SCHEMA_VERSION, destinationTaskId }) + "\n";
    let created = null;
    try {
      created = openPrivateFile(metadataPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        "destination metadata");
      fs.writeFileSync(created.fd, expected);
      fs.fsyncSync(created.fd);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    } finally {
      if (created != null) fs.closeSync(created.fd);
    }
    let content;
    const opened = openPrivateFile(metadataPath, fs.constants.O_RDONLY, "destination metadata");
    try {
      content = fs.readFileSync(opened.fd, "utf8");
      fs.fsyncSync(opened.fd);
      syncDirectory(directory);
    } finally {
      fs.closeSync(opened.fd);
    }
    let metadata;
    try { metadata = JSON.parse(content); }
    catch { throw labError("INBOX_CORRUPT", "destination metadata is not valid JSON"); }
    if (metadata?.schemaVersion !== SCHEMA_VERSION || metadata?.destinationTaskId !== destinationTaskId) {
      throw labError("INBOX_CORRUPT", "destination metadata does not match the requested destination");
    }
  }

  #journalPath(destinationTaskId) {
    return labJournalPath(this.#rootDir, destinationTaskId);
  }

  #load(destinationTaskId) {
    const journalPath = this.#journalPath(destinationTaskId);
    const state = {
      deliveries: [],
      byId: new Map(),
      acks: new Map(),
      nextSequence: 1,
    };
    let opened;
    try {
      opened = openPrivateFile(journalPath, fs.constants.O_RDONLY, "inbox journal");
    } catch (error) {
      if (error?.code === "ENOENT") return state;
      throw error;
    }
    let text;
    try {
      if (opened.stat.size > this.#limits.maxJournalBytes) {
        throw labError("INBOX_FULL", "inbox journal exceeds its bounded size");
      }
      text = fs.readFileSync(opened.fd, "utf8");
    } finally {
      fs.closeSync(opened.fd);
    }
    if (text.length === 0) return state;
    if (!text.endsWith("\n")) {
      throw labError("INBOX_CORRUPT", "inbox journal has a partial trailing record");
    }
    const lines = text.slice(0, -1).split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.length === 0) {
        throw labError("INBOX_CORRUPT", `inbox journal has an empty record at line ${index + 1}`);
      }
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        throw labError("INBOX_CORRUPT", `inbox journal record ${index + 1} is not valid JSON`);
      }
      if (event?.schemaVersion !== SCHEMA_VERSION || event?.destinationTaskId !== destinationTaskId) {
        throw labError("INBOX_CORRUPT", `inbox journal record ${index + 1} has the wrong identity`);
      }
      if (event.type === "delivery") {
        if (typeof event.deliveryId !== "string" || event.deliveryId.length === 0 ||
            event.deliveryId === event.turnId ||
            typeof event.senderTaskId !== "string" || event.senderTaskId.length === 0 ||
            typeof event.turnId !== "string" || event.turnId.length === 0 ||
            (event.correlationId !== null && typeof event.correlationId !== "string") ||
            typeof event.payload !== "string" ||
            !Number.isSafeInteger(event.sequence) || event.sequence !== state.nextSequence ||
            typeof event.createdAt !== "string") {
          throw labError("INBOX_CORRUPT", `inbox delivery record ${index + 1} is malformed`);
        }
        if (state.byId.has(event.deliveryId)) {
          throw labError("INBOX_CORRUPT", `inbox delivery record ${index + 1} duplicates an identity`);
        }
        state.deliveries.push(event);
        state.byId.set(event.deliveryId, event);
        state.nextSequence += 1;
      } else if (event.type === "ack") {
        if (typeof event.deliveryId !== "string" || typeof event.acknowledgedBy !== "string" ||
            typeof event.acknowledgedAt !== "string" || !state.byId.has(event.deliveryId)) {
          throw labError("INBOX_CORRUPT", `inbox acknowledgement record ${index + 1} is malformed`);
        }
        if (state.acks.has(event.deliveryId)) {
          throw labError("INBOX_CORRUPT", `inbox acknowledgement record ${index + 1} duplicates an identity`);
        }
        state.acks.set(event.deliveryId, event);
      } else {
        throw labError("INBOX_CORRUPT", `inbox journal record ${index + 1} has an unknown type`);
      }
    }
    return state;
  }

  #append(destinationTaskId, event) {
    const journalPath = this.#journalPath(destinationTaskId);
    const line = Buffer.from(JSON.stringify(event) + "\n", "utf8");
    if (line.length > this.#limits.maxJournalBytes) {
      throw labError("INBOX_FULL", "record exceeds the bounded journal size");
    }
    let opened;
    let created = false;
    try {
      opened = openPrivateFile(journalPath, fs.constants.O_APPEND | fs.constants.O_WRONLY, "inbox journal");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      opened = openPrivateFile(journalPath,
        fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        "inbox journal");
      created = true;
    }
    try {
      if (opened.stat.size + line.length > this.#limits.maxJournalBytes) {
        throw labError("INBOX_FULL", "record would exceed the bounded journal size");
      }
      let offset = 0;
      while (offset < line.length) {
        const written = fs.writeSync(opened.fd, line, offset, line.length - offset);
        if (!Number.isSafeInteger(written) || written <= 0) {
          throw labError("INBOX_WRITE_FAILED", "inbox journal write made no progress");
        }
        offset += written;
      }
      fs.fsyncSync(opened.fd);
      if (created) syncDirectory(path.dirname(journalPath));
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  #confirmJournal(destinationTaskId) {
    const journalPath = this.#journalPath(destinationTaskId);
    const opened = openPrivateFile(journalPath, fs.constants.O_RDONLY, "inbox journal");
    try {
      fs.fsyncSync(opened.fd);
      syncDirectory(path.dirname(journalPath));
    } finally {
      fs.closeSync(opened.fd);
    }
  }
}
