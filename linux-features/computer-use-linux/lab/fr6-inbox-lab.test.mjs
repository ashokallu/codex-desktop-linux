import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  InboxLab,
  labDestinationDirectory,
  labJournalPath,
} from "./fr6-inbox-lab.mjs";

const PRIVATE_TMPDIR = process.env.TMPDIR;
const execFileAsync = promisify(execFile);

function assertPrivateDiskBackedTmpdir() {
  assert.ok(PRIVATE_TMPDIR, "the guarded runner must set TMPDIR");
  assert.ok(path.isAbsolute(PRIVATE_TMPDIR), "TMPDIR must be absolute");
  assert.notEqual(PRIVATE_TMPDIR, "/tmp");
  assert.notEqual(PRIVATE_TMPDIR, "/var/tmp");
  assert.notEqual(PRIVATE_TMPDIR, "/dev/shm");
  const stat = fs.lstatSync(PRIVATE_TMPDIR);
  assert.equal(stat.isDirectory(), true);
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.mode & 0o077, 0, "TMPDIR must be private");
  const filesystemType = fs.statfsSync(PRIVATE_TMPDIR).type;
  assert.equal([0x01021994, 0x858458f6].includes(filesystemType), false,
    "TMPDIR must be disk-backed, not tmpfs or ramfs");
}

function labRoot(t) {
  assertPrivateDiskBackedTmpdir();
  const root = fs.mkdtempSync(path.join(PRIVATE_TMPDIR, "fr6-inbox-"));
  const labs = [];
  t.after(async () => {
    for (const lab of labs) await lab.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    open(authorization, limits) {
      const lab = new InboxLab({
        rootDir: root,
        authorization,
        ...(limits == null ? {} : { limits }),
      });
      labs.push(lab);
      return lab;
    },
  };
}

function authorizationFor(pairs) {
  const allowed = new Set(pairs.map(([sender, destination]) => `${sender}\u0000${destination}`));
  return {
    canSend: ({ senderTaskId, destinationTaskId }) =>
      allowed.has(`${senderTaskId}\u0000${destinationTaskId}`),
  };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function readJournal(root, destination) {
  return fs.readFileSync(labJournalPath(root, destination), "utf8")
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("six concurrent senders preserve ordered delivery, exact acknowledgement, unread, and restart", async (t) => {
  const { root, open } = labRoot(t);
  const destination = "task-z";
  const turnId = "turn-busy-1";
  const senders = ["task-x", "task-y", "task-1", "task-2", "task-3", "task-4"];
  const authorization = authorizationFor(senders.map((sender) => [sender, destination]));
  let lab = open(authorization);

  const firstSix = await Promise.all(senders.map((sender) => lab.enqueue({
    actorTaskId: sender,
    senderTaskId: sender,
    destinationTaskId: destination,
    turnId,
    correlationId: `corr:${sender}:1`,
    payload: `sentinel:${sender}:1`,
  })));

  assert.equal(firstSix.length, 6);
  assert.equal(new Set(firstSix.map((delivery) => delivery.deliveryId)).size, 6);
  for (const [index, delivery] of firstSix.entries()) {
    assert.notEqual(delivery.deliveryId, turnId);
    assert.equal(delivery.senderTaskId, senders[index]);
    assert.equal(delivery.destinationTaskId, destination);
    assert.equal(delivery.turnId, turnId);
    assert.equal(delivery.correlationId, `corr:${senders[index]}:1`);
    assert.equal(delivery.unread, true);
    assert.equal(delivery.duplicate, false);
  }

  const firstInbox = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
  assert.equal(firstInbox.unreadCount, 6);
  assert.deepEqual(firstInbox.deliveries.map((delivery) => delivery.sequence), [1, 2, 3, 4, 5, 6]);
  assert.equal(new Set(firstInbox.deliveries.map((delivery) => delivery.turnId)).size, 1);

  const seventh = await lab.enqueue({
    actorTaskId: "task-x",
    senderTaskId: "task-x",
    destinationTaskId: destination,
    turnId,
    correlationId: "corr:task-x:2",
    payload: "sentinel:task-x:2",
  });
  assert.equal(seventh.sequence, 7);
  assert.equal(seventh.unread, true);

  const beforeRestart = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
  assert.equal(beforeRestart.unreadCount, 7);
  assert.deepEqual(beforeRestart.deliveries.map((delivery) => delivery.sequence), [1, 2, 3, 4, 5, 6, 7]);
  const xSequences = beforeRestart.deliveries
    .filter((delivery) => delivery.senderTaskId === "task-x")
    .map((delivery) => delivery.sequence);
  assert.equal(xSequences.length, 2);
  assert.ok(xSequences[0] < xSequences[1], "one source keeps its send order");

  await lab.close();
  lab = open(authorization);
  const afterRestart = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
  assert.deepEqual(
    afterRestart.deliveries.map((delivery) => delivery.deliveryId),
    beforeRestart.deliveries.map((delivery) => delivery.deliveryId),
  );
  assert.deepEqual(
    afterRestart.deliveries.map((delivery) => delivery.payload),
    beforeRestart.deliveries.map((delivery) => delivery.payload),
  );
  assert.equal(afterRestart.unreadCount, 7);

  await assert.rejects(lab.enqueue({
    actorTaskId: "intruder",
    senderTaskId: "intruder",
    destinationTaskId: destination,
    turnId,
    correlationId: "corr:intruder",
    payload: "not authorized",
  }), (error) => error?.code === "UNAUTHORIZED");
  await assert.rejects(lab.readInbox({
    actorTaskId: "task-x",
    destinationTaskId: destination,
  }), (error) => error?.code === "UNAUTHORIZED");
  await assert.rejects(lab.acknowledge({
    actorTaskId: "task-x",
    destinationTaskId: destination,
    deliveryId: seventh.deliveryId,
  }), (error) => error?.code === "UNAUTHORIZED");

  const ownDelivery = await lab.readDelivery({
    actorTaskId: "task-x",
    destinationTaskId: destination,
    deliveryId: seventh.deliveryId,
  });
  assert.equal(ownDelivery.unread, true);
  assert.equal(ownDelivery.payload, "sentinel:task-x:2");

  const originals = afterRestart.deliveries.slice(0, 6);
  for (const [index, delivery] of [...originals].reverse().entries()) {
    const acknowledgement = await lab.acknowledge({
      actorTaskId: destination,
      destinationTaskId: destination,
      deliveryId: delivery.deliveryId,
    });
    assert.equal(acknowledgement.duplicate, false);
    assert.equal(acknowledgement.unread, false);
    const inbox = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
    assert.equal(inbox.unreadCount, 6 - index);
  }

  const repeatedAck = await lab.acknowledge({
    actorTaskId: destination,
    destinationTaskId: destination,
    deliveryId: originals[0].deliveryId,
  });
  const repeatedAckAgain = await lab.acknowledge({
    actorTaskId: destination,
    destinationTaskId: destination,
    deliveryId: originals[0].deliveryId,
  });
  assert.equal(repeatedAck.duplicate, true);
  assert.equal(repeatedAckAgain.duplicate, true);
  assert.equal(repeatedAckAgain.acknowledgedAt, repeatedAck.acknowledgedAt);

  const afterAcknowledgements = await lab.readInbox({
    actorTaskId: destination,
    destinationTaskId: destination,
  });
  assert.equal(afterAcknowledgements.unreadCount, 1);
  assert.equal(
    afterAcknowledgements.deliveries.find((delivery) => delivery.deliveryId === seventh.deliveryId).unread,
    true,
  );

  await lab.acknowledge({
    actorTaskId: destination,
    destinationTaskId: destination,
    deliveryId: seventh.deliveryId,
  });
  const ownAcknowledged = await lab.readDelivery({
    actorTaskId: "task-x",
    destinationTaskId: destination,
    deliveryId: seventh.deliveryId,
  });
  assert.equal(ownAcknowledged.unread, false);

  await lab.close();
  lab = open(authorization);
  const finalInbox = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
  assert.equal(finalInbox.unreadCount, 0);
  assert.equal(
    finalInbox.deliveries.find((delivery) => delivery.deliveryId === seventh.deliveryId).unread,
    false,
  );

  const journal = readJournal(root, destination);
  assert.equal(journal.filter((event) => event.type === "delivery").length, 7);
  assert.deepEqual(
    journal.filter((event) => event.type === "delivery").map((event) => event.sequence),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.equal(fs.lstatSync(labJournalPath(root, destination)).mode & 0o777, 0o600);
  assert.equal(fs.lstatSync(labDestinationDirectory(root, destination)).mode & 0o777, 0o700);
});

test("same delivery ID deduplicates exact retries and rejects conflicts", async (t) => {
  const { root, open } = labRoot(t);
  const destination = "task-z";
  const authorization = authorizationFor([
    ["task-x", destination],
    ["task-y", destination],
  ]);
  const lab = open(authorization);
  const base = {
    actorTaskId: "task-x",
    senderTaskId: "task-x",
    destinationTaskId: destination,
    turnId: "turn-1",
    correlationId: "corr-1",
    payload: "payload-1",
    deliveryId: "delivery-fixed",
  };

  const first = await lab.enqueue(base);
  assert.equal(first.sequence, 1);
  assert.equal(first.duplicate, false);

  const retry = await lab.enqueue(base);
  assert.equal(retry.sequence, 1);
  assert.equal(retry.duplicate, true);
  assert.equal((await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination })).unreadCount, 1);

  await assert.rejects(lab.enqueue({ ...base, payload: "payload-2" }),
    (error) => error?.code === "DELIVERY_ID_CONFLICT");
  await assert.rejects(lab.enqueue({ ...base, actorTaskId: "task-y", senderTaskId: "task-y" }),
    (error) => error?.code === "DELIVERY_ID_CONFLICT");
  await assert.rejects(lab.enqueue({ ...base, turnId: "turn-2" }),
    (error) => error?.code === "DELIVERY_ID_CONFLICT");

  const inbox = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
  assert.equal(inbox.deliveries.length, 1);
  assert.equal(inbox.deliveries[0].payload, "payload-1");
  assert.equal(inbox.unreadCount, 1);
  assert.equal(readJournal(root, destination).length, 1);

  const firstAck = await lab.acknowledge({
    actorTaskId: destination,
    destinationTaskId: destination,
    deliveryId: "delivery-fixed",
  });
  const secondAck = await lab.acknowledge({
    actorTaskId: destination,
    destinationTaskId: destination,
    deliveryId: "delivery-fixed",
  });
  assert.equal(firstAck.duplicate, false);
  assert.equal(secondAck.duplicate, true);
  assert.equal(secondAck.acknowledgedAt, firstAck.acknowledgedAt);
  assert.equal(readJournal(root, destination).length, 2);
});

test("correlation-filtered wait wakes only for its match and preserves unrelated unread", async (t) => {
  const { open } = labRoot(t);
  const destination = "task-x";
  const authorization = authorizationFor([
    ["task-y", destination],
    ["task-z", destination],
  ]);
  const lab = open(authorization);

  let settled = false;
  const waiting = lab.waitForDelivery({
    actorTaskId: destination,
    destinationTaskId: destination,
    correlationId: "corr:DX",
    senderTaskId: "task-z",
    timeoutMs: 500,
  }).then((result) => {
    settled = true;
    return result;
  });

  await delay(20);
  assert.equal(settled, false);

  const unrelated = await lab.enqueue({
    actorTaskId: "task-y",
    senderTaskId: "task-y",
    destinationTaskId: destination,
    turnId: "turn-x",
    correlationId: "corr:DY",
    payload: "DY",
  });
  await delay(30);
  assert.equal(settled, false, "an unrelated delivery must not wake the filtered wait");

  const afterUnrelated = await lab.readInbox({
    actorTaskId: destination,
    destinationTaskId: destination,
  });
  assert.equal(afterUnrelated.unreadCount, 1);
  assert.equal(afterUnrelated.deliveries[0].deliveryId, unrelated.deliveryId);
  assert.equal(afterUnrelated.deliveries[0].unread, true);

  const matched = await lab.enqueue({
    actorTaskId: "task-z",
    senderTaskId: "task-z",
    destinationTaskId: destination,
    turnId: "turn-x",
    correlationId: "corr:DX",
    payload: "DX",
  });
  const result = await waiting;
  assert.equal(result.timedOut, false);
  assert.equal(result.delivery.deliveryId, matched.deliveryId);
  assert.equal(result.delivery.senderTaskId, "task-z");
  assert.equal(result.delivery.correlationId, "corr:DX");
  assert.equal(result.delivery.unread, true);

  const afterWait = await lab.readInbox({
    actorTaskId: destination,
    destinationTaskId: destination,
  });
  assert.equal(afterWait.unreadCount, 2, "a wait must not acknowledge or consume either delivery");
  assert.equal(
    afterWait.deliveries.find((delivery) => delivery.deliveryId === unrelated.deliveryId).unread,
    true,
  );

  await lab.acknowledge({
    actorTaskId: destination,
    destinationTaskId: destination,
    deliveryId: matched.deliveryId,
  });
  const afterAck = await lab.readInbox({
    actorTaskId: destination,
    destinationTaskId: destination,
  });
  assert.equal(afterAck.unreadCount, 1);
  assert.equal(
    afterAck.deliveries.find((delivery) => delivery.deliveryId === unrelated.deliveryId).unread,
    true,
  );

  const ackedWait = await lab.waitForDelivery({
    actorTaskId: destination,
    destinationTaskId: destination,
    correlationId: "corr:DX",
    senderTaskId: "task-z",
    timeoutMs: 0,
  });
  assert.equal(ackedWait.timedOut, true);

  await assert.rejects(lab.waitForDelivery({
    actorTaskId: "task-y",
    destinationTaskId: destination,
    correlationId: "corr:DY",
    timeoutMs: 0,
  }), (error) => error?.code === "UNAUTHORIZED");
});

test("bounded capacity rejects without changing the journal", async (t) => {
  const { root, open } = labRoot(t);
  const destination = "task-z";
  const lab = open(
    authorizationFor([["task-x", destination]]),
    { maxMessagesPerInbox: 1 },
  );
  const first = await lab.enqueue({
    actorTaskId: "task-x",
    senderTaskId: "task-x",
    destinationTaskId: destination,
    turnId: "turn-1",
    correlationId: "corr-1",
    payload: "payload-1",
  });
  const before = fs.readFileSync(labJournalPath(root, destination));
  await assert.rejects(lab.enqueue({
    actorTaskId: "task-x",
    senderTaskId: "task-x",
    destinationTaskId: destination,
    turnId: "turn-1",
    correlationId: "corr-2",
    payload: "payload-2",
  }), (error) => error?.code === "INBOX_FULL");
  const after = fs.readFileSync(labJournalPath(root, destination));
  assert.deepEqual(after, before, "a rejected enqueue must not change the journal");
  const inbox = await lab.readInbox({ actorTaskId: destination, destinationTaskId: destination });
  assert.equal(inbox.unreadCount, 1);
  assert.equal(inbox.deliveries[0].deliveryId, first.deliveryId);
});

test("a waiter observes another instance without consuming the delivery", async (t) => {
  const { open } = labRoot(t);
  const reader = open();
  const writer = open();
  const waiting = reader.waitForDelivery({
    actorTaskId: "receiver", destinationTaskId: "receiver", correlationId: "match", timeoutMs: 1_000,
  });
  await delay(30);
  const sent = await writer.enqueue({
    actorTaskId: "sender", senderTaskId: "sender", destinationTaskId: "receiver",
    turnId: "turn", correlationId: "match", payload: "cross-instance",
  });
  const result = await waiting;
  assert.equal(result.timedOut, false);
  assert.equal(result.delivery.deliveryId, sent.deliveryId);
  assert.equal((await reader.readInbox({ actorTaskId: "receiver", destinationTaskId: "receiver" })).unreadCount, 1);
});

test("a held lock is not reclaimed because its modification time is old", async (t) => {
  const { root, open } = labRoot(t);
  const lab = open(undefined, { lockWaitMs: 40 });
  await lab.readInbox({ actorTaskId: "receiver", destinationTaskId: "receiver" });
  const lock = path.join(labDestinationDirectory(root, "receiver"), "lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(lock, old, old);
  await assert.rejects(lab.readInbox({ actorTaskId: "receiver", destinationTaskId: "receiver" }),
    (error) => error?.code === "INBOX_BUSY");
  assert.equal(fs.lstatSync(lock).isDirectory(), true);
});

test("journal byte limits reject before mutation, including an oversized first record", async (t) => {
  const { root, open } = labRoot(t);
  const lab = open(undefined, { maxJournalBytes: 350 });
  const request = { actorTaskId: "sender", senderTaskId: "sender", destinationTaskId: "receiver",
    turnId: "turn", correlationId: "one", payload: "payload" };
  await lab.enqueue(request);
  const journal = labJournalPath(root, "receiver");
  const before = fs.readFileSync(journal);
  await assert.rejects(lab.enqueue({ ...request, correlationId: "two" }),
    (error) => error?.code === "INBOX_FULL");
  assert.deepEqual(fs.readFileSync(journal), before);
  const tiny = open(undefined, { maxJournalBytes: 16 });
  await assert.rejects(tiny.enqueue({ ...request, destinationTaskId: "another" }),
    (error) => error?.code === "INBOX_FULL");
  assert.equal(fs.existsSync(labJournalPath(root, "another")), false);
});

test("sender fixture identity and a waiting reader's current authorization are checked", async (t) => {
  const { open } = labRoot(t);
  let canRead = true;
  const lab = open({ canReadInbox: ({ actorTaskId, destinationTaskId }) =>
    canRead && actorTaskId === destinationTaskId });
  await assert.rejects(lab.enqueue({ actorTaskId: "impostor", senderTaskId: "sender",
    destinationTaskId: "receiver", turnId: "turn", correlationId: "match", payload: "x" }),
  (error) => error?.code === "UNAUTHORIZED");
  const denied = assert.rejects(lab.waitForDelivery({ actorTaskId: "receiver", destinationTaskId: "receiver",
    correlationId: "match", timeoutMs: 1_000 }), (error) => error?.code === "UNAUTHORIZED");
  await delay(40);
  canRead = false;
  await denied;
});

test("independent instances serialize initial metadata and delivery appends", async (t) => {
  const { open } = labRoot(t);
  const labs = Array.from({ length: 4 }, () => open());
  await Promise.all(labs.map((lab, index) => lab.enqueue({
    actorTaskId: `sender-${index}`, senderTaskId: `sender-${index}`, destinationTaskId: "receiver",
    turnId: "turn", correlationId: `correlation-${index}`, payload: `payload-${index}`,
  })));
  const inbox = await labs[0].readInbox({ actorTaskId: "receiver", destinationTaskId: "receiver" });
  assert.deepEqual(inbox.deliveries.map((delivery) => delivery.sequence), [1, 2, 3, 4]);
  assert.equal(inbox.unreadCount, 4);
});

test("a separate process can deliver to an existing waiter through the shared lab journal", async (t) => {
  const { root, open } = labRoot(t);
  const reader = open();
  const waiting = reader.waitForDelivery({
    actorTaskId: "receiver", destinationTaskId: "receiver", correlationId: "cross-process", timeoutMs: 5_000,
  });
  const moduleUrl = new URL("./fr6-inbox-lab.mjs", import.meta.url).href;
  const script = `import { InboxLab } from ${JSON.stringify(moduleUrl)};
    const lab = new InboxLab({ rootDir: process.argv[1] });
    await lab.enqueue({ actorTaskId: 'sender', senderTaskId: 'sender', destinationTaskId: 'receiver',
      turnId: 'turn', correlationId: 'cross-process', payload: 'from another process' });
    await lab.close();`;
  await execFileAsync(process.execPath, ["--input-type=module", "-e", script, root], { timeout: 5_000 });
  const result = await waiting;
  assert.equal(result.timedOut, false);
  assert.equal(result.delivery.payload, "from another process");
});
