// Runs only through the existing disposable hosted integration harness.
// write, read and rival are distinct backends. Use rival exclusively for
// reconciliation here, and read for independent persisted-state assertions.
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/pg-proxy";

import { reconcileCreativeReferenceDecision } from "../src/server/ai/creative-reference-reconciliation.ts";

export async function testReconciliation(t, {
  read, write, rival, seed, check, save, transaction, authority, request, persisted,
}) {
  const tx = transaction(write);

  // Inspect calls outside the reconciler, since it deliberately hides errors.
  async function observe(id, attempt, expected, { fail = false, foreign = false } = {}) {
    const calls = [];
    const db = drizzle(async (sql, params, method) => {
      calls.push({ sql, params, method });
      if (fail) throw new Error("simulated unavailable read");
      return { rows: await rival(sql, params) };
    });
    await rival("BEGIN READ ONLY");
    try {
      const result = await reconcileCreativeReferenceDecision(db, id, attempt);
      assert.equal(calls.length, foreign ? 0 : 1);
      for (const { sql, params, method } of calls) {
        assert.equal(method, "all");
        assert.match(sql, /^select /i);
        assert.doesNotMatch(sql, /;|\b(insert|update|delete|merge|call)\b/i);
        assert.deepEqual(params, [id, "shared", 2]);
      }
      assert.equal(result, expected);
    } finally {
      await rival("ROLLBACK");
    }
  }

  await t.test("lost acknowledgement after COMMIT, failed read and owner isolation", async () => {
    const id = "ack";
    const other = "same-source";
    await seed(write, id, "shared", 1);
    await seed(write, other, "shared", 1);
    const attempt = request(id);
    let committed = false;
    const loseAcknowledgement = async (work) => {
      const result = await tx(work);
      assert.equal(result, "saved");
      committed = true;
      throw new Error("simulated lost acknowledgement");
    };
    assert.equal(await save(loseAcknowledgement, authority(id), attempt), "unconfirmed");
    assert.ok(committed);
    await persisted(id, [[1, 3, "approved", "callback"]]);
    await observe(id, attempt, "match");
    await observe(id, attempt, "unknown", { fail: true });
    await observe(other, attempt, "unknown", { foreign: true });
    await observe(other, request(other), "unknown");
    await observe("absent", request("absent"), "unknown");
    await persisted(other, []);
    await persisted(id, [[1, 3, "approved", "callback"]]);
  });

  await t.test("failure before COMMIT leaves no review and a later rejection conflicts", async () => {
    const id = "failed";
    await seed(write, id, "shared", 1);
    const attempt = request(id);
    let injected = false;
    const abort = transaction(write, async (result) => {
      assert.equal(result, "saved");
      await persisted(id, []);
      injected = true;
      throw new Error("simulated pre-commit failure");
    });
    assert.equal(await save(abort, authority(id), attempt), "unconfirmed");
    assert.ok(injected);
    await persisted(id, []);
    await observe(id, attempt, "unknown");
    const reject = request(id, "rejected");
    assert.equal(await save(tx, authority(id), reject), "saved");
    await observe(id, attempt, "changed");
    await observe(id, reject, "match");
    await persisted(id, [[1, 3, "rejected", null]]);
  });

  await t.test("withdrawal under a new policy and rollback keep the original binding", async () => {
    const id = "withdraw";
    const approval = request(id);
    const withdrawal = request(id, "withdrawn");
    await seed(write, id, "shared", 1);
    assert.equal(await save(tx, authority(id), approval), "saved");
    let observedBeforeCommit = false;
    const held = transaction(write, async (result) => {
      assert.equal(result, "saved");
      await observe(id, approval, "match");
      await observe(id, withdrawal, "changed");
      observedBeforeCommit = true;
    });
    assert.equal(await save(held, authority(id, 4), withdrawal), "saved");
    assert.ok(observedBeforeCommit);
    await observe(id, approval, "changed");
    await observe(id, withdrawal, "match");
    await observe(id, { ...withdrawal, policyRevision: 4 }, "unknown");
    // The existing selection check uses policy 3 again after policy 4.
    await check(read, id, [], 1);
    await observe(id, withdrawal, "match");
    await persisted(id, [[1, 3, "withdrawn", null]]);
  });

  await t.test("an uncommitted edit is invisible, then the new head supersedes the old approval", async () => {
    const id = "advance";
    const attempt = request(id);
    const next = request(id, "approved", 2);
    await seed(write, id, "shared", 1);
    assert.equal(await save(tx, authority(id), attempt), "saved");
    await tx(async () => {
      await seed(write, id, "shared", 2);
      await observe(id, attempt, "match");
    });
    await observe(id, attempt, "changed");
    await observe(id, next, "unknown");
    await check(read, id, [], 1);
    await persisted(id, [[1, 3, "approved", "callback"]]);
    assert.equal(await save(tx, authority(id), next), "saved");
    await observe(id, attempt, "changed");
    await observe(id, next, "match");
    await persisted(id, [[1, 3, "approved", "callback"], [2, 3, "approved", "callback"]]);
  });
}
