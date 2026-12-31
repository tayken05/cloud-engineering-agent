// Hosted-only extension of the CX-020 harness. The harness verifies the
// service, migration and checkout, then closes both pairs of sessions.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { drizzle } from "drizzle-orm/pg-proxy";

import { saveCreativeReferenceDecision } from "../src/server/ai/creative-reference-writer.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";

function transaction(session, beforeCommit) {
  return async (work) => {
    await session("BEGIN ISOLATION LEVEL READ COMMITTED");
    try {
      const db = drizzle(async (sql, params) => ({ rows: await session(sql, params) }));
      const result = await work(db);
      if (beforeCommit) await beforeCommit(result);
      await session("COMMIT");
      return result;
    } catch (error) {
      await session("ROLLBACK");
      throw error;
    }
  };
}

function authority(authenticatedOwnerId, policy = 3, now = Date.now) {
  return { authenticatedOwnerId, policyRevision: () => policy, now };
}

// Observe a real wait on the first lock, not a scheduling delay or a
// uniqueness conflict on the review insert. The holder is session A.
async function waitForHeadLock(holder, pid) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const rows = await holder(`SELECT pg_backend_pid() = ANY(pg_blocking_pids(pid))
      AND query LIKE '%creative_reference_heads%' FROM pg_stat_activity WHERE pid=$1`, [pid]);
    if (rows[0]?.[0] === true) return;
    // Refresh pg_stat_activity inside the open holder transaction.
    await holder("SELECT pg_stat_clear_snapshot()");
    await delay(10);
  }
  assert.fail("second backend did not wait on the current head");
}

export async function testPersistence(t, { read, write, rival, seed, check, until, reconciliation }) {
  const [[pid]] = await rival("SELECT pg_backend_pid()");
  const [[first]] = await write("SELECT pg_backend_pid()");
  const [[observer]] = await read("SELECT pg_backend_pid()");
  assert.equal(new Set([pid, first, observer]).size, 3);
  const save = saveCreativeReferenceDecision;
  const tx = transaction(write);
  const request = (ownerId, decision = "approved", revision = 1) => ({
    ownerId, sourceId: "shared", revision, project: "cloud-x", purpose: "creative-inspiration",
    policyRevision: 3, rights: "observation-only", effectiveAt: 1, expiresAt: until,
    fingerprint: inspectCreativeMaterial({ ocr: "Synthetic scene " + ownerId + revision }).fingerprint,
    decision, observation: decision === "approved" ? "callback" : null,
  });
  const persisted = async (id, expected) => {
    const rows = await read(`SELECT revision, policy_revision, decision, observation
      FROM creative_reference_reviews WHERE owner_id=$1 AND source_id=$2 ORDER BY revision`, [id, "shared"]);
    assert.deepEqual(rows, expected);
  };

  await t.test("owner isolation, approval, stale policy withdrawal and rollback replay", async () => {
    const id = "policy";
    await seed(write, id, "shared", 1);
    await seed(write, "neighbor", "shared", 1);
    const approval = request(id);
    assert.equal(await save(tx, authority("neighbor"), approval), "unchanged");
    await persisted(id, []);
    await persisted("neighbor", []);
    assert.equal(await save(tx, authority(id), approval), "saved");
    assert.equal(await save(tx, authority(id), approval), "unchanged");
    await persisted(id, [[1, 3, "approved", "callback"]]);
    await check(read, id, ["callback"], 1);
    const withdraw = request(id, "withdrawn");
    assert.equal(await save(tx, authority("neighbor", 4), withdraw), "unchanged");
    await persisted(id, [[1, 3, "approved", "callback"]]);
    assert.equal(await save(tx, authority(id, 4), withdraw), "saved");
    assert.equal(await save(tx, authority(id, 3), approval), "unchanged");
    await persisted(id, [[1, 3, "withdrawn", null]]);
    await check(read, id, [], 1);
  });

  await t.test("a competing approval waits for rejection even with no initial review", async () => {
    const id = "contest";
    await seed(write, id, "shared", 1);
    let second;
    const winner = transaction(write, async () => {
      second = save(transaction(rival), authority(id), request(id));
      await waitForHeadLock(write, pid);
    });
    const outcome = await save(winner, authority(id), request(id, "rejected"));
    const loser = await second;
    assert.equal(outcome, "saved");
    assert.equal(loser, "unchanged");
    await persisted(id, [[1, 3, "rejected", null]]);
    await check(read, id, [], 1);
  });

  await t.test("a committed edit invalidates a blocked submission and requires fresh approval", async () => {
    const id = "edit";
    await seed(write, id, "shared", 1);
    const stale = request(id);
    let waiting;
    await transaction(write)(async () => {
      await seed(write, id, "shared", 2);
      waiting = save(transaction(rival), authority(id), stale);
      await waitForHeadLock(write, pid);
    });
    assert.equal(await waiting, "unchanged");
    await persisted(id, []);
    await check(read, id, [], 1);
    assert.equal(await save(tx, authority(id), request(id, "approved", 2)), "saved");
    assert.equal(await save(tx, authority(id), stale), "unchanged");
    await persisted(id, [[2, 3, "approved", "callback"]]);
    await check(read, id, ["callback"], 1);
  });

  await t.test("a blocked approval rechecks the trusted clock and an expired approval remains withdrawable", async () => {
    const id = "expiry";
    await seed(write, id, "shared", 1);
    let clock = until - 1;
    let waiting;
    await transaction(write)(async () => {
      await write("SELECT 1 FROM creative_reference_heads WHERE owner_id=$1 FOR UPDATE", [id]);
      waiting = save(transaction(rival), authority(id, 3, () => clock), request(id));
      await waitForHeadLock(write, pid);
      clock = until;
    });
    assert.equal(await waiting, "unchanged");
    await persisted(id, []);
    assert.equal(await save(tx, authority(id), request(id)), "saved");
    assert.equal(await save(tx, authority(id, 3, () => until), request(id, "withdrawn")), "saved");
    await persisted(id, [[1, 3, "withdrawn", null]]);
    await check(read, id, [], 1);
  });

  await t.test("injected failure after RETURNING rolls back the entire write", async () => {
    const id = "abort";
    await seed(write, id, "shared", 1);
    let injected = false;
    const abort = transaction(write, async (result) => {
      assert.equal(result, "saved");
      await persisted(id, []);
      injected = true;
      throw new Error("synthetic failure before commit");
    });
    assert.equal(await save(abort, authority(id), request(id)), "unconfirmed");
    assert.ok(injected);
    await persisted(id, []);
    await check(read, id, [], 1);
  });

  if (reconciliation) {
    const { testReconciliation } = await import("./cx-023-reference-integration.mjs");
    await testReconciliation(t, {
      read, write, rival, seed, check, save, transaction, authority, request, persisted,
    });
  }
}
