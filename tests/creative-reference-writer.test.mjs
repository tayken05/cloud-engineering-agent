import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { saveCreativeReferenceDecision } from "../src/server/ai/creative-reference-writer.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";
import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";

const owner = "synthetic";
const binding = {
  ownerId: owner, sourceId: "sample", revision: 1, project: "cloud-x", purpose: "creative-inspiration",
  policyRevision: 3, fingerprint: inspectCreativeMaterial({ text: "Scene" }).fingerprint,
  rights: "observation-only", effectiveAt: 10, expiresAt: 100,
};
const approval = { ...binding, decision: "approved", observation: "callback" };
const rejection = { ...binding, decision: "rejected", observation: null };
const withdrawal = { ...binding, decision: "withdrawn", observation: null };

function fixture() {
  const state = {
    calls: [], attempts: 0, commits: 0, rollbacks: 0, time: 50, policy: 3,
    heads: [[owner, "sample", 1]],
    revisions: [[...Object.values(binding), "Scene", null, null, null, null, null, false, false, false]],
    reviews: [], returned: [Object.values(approval)],
  };
  const authority = { authenticatedOwnerId: owner, policyRevision: () => state.policy, now: () => state.time };
  const db = drizzle(async (sql, params) => {
    state.calls.push({ sql, params });
    state.wait?.(state.calls.length);
    if (sql.startsWith("select")) {
      if (sql.includes("creative_reference_heads")) return { rows: state.heads };
      if (sql.includes("creative_reference_revisions")) return { rows: state.revisions };
      return { rows: state.reviews };
    }
    return { rows: state.returned };
  });
  const transaction = async (work) => {
    state.attempts++;
    let result;
    try {
      result = await work(db);
    } catch (error) {
      state.rollbacks++;
      throw error;
    }
    state.commits++;
    if (state.lost) throw new Error("synthetic lost acknowledgement");
    return result;
  };
  return { state, authority, save: (request) => saveCreativeReferenceDecision(transaction, authority, request) };
}

test("locks the owner head before reading the revision and absent review and verifies the insert", async () => {
  const { save, state } = fixture();
  assert.equal(await save(approval), "saved");
  assert.equal(state.attempts, 1);
  assert.equal(state.commits, 1);
  assert.equal(state.calls.length, 4);
  for (const [i, table] of ["heads", "revisions", "reviews"].entries()) {
    const { sql, params } = state.calls[i];
    assert.match(sql, new RegExp('from "creative_reference_' + table + '" where .* for update$'));
    assert.ok(!sql.includes(owner));
    assert.deepEqual(params, i ? [owner, "sample", 1] : [owner, "sample"]);
  }
  assert.match(state.calls[3].sql, /^insert .* returning /);
  assert.equal(await readCurrentCreativeReferences(owner), null);
});

test("trusted identity and safe scalar proposal are required before database work", async () => {
  const { save, state, authority } = fixture();
  const trap = () => assert.fail("unsafe access");
  for (const request of [null, { ...approval, ownerId: "other" }, { ...approval, extra: 1 },
    new Proxy(approval, { get: trap }), Object.defineProperty({ ...approval }, "sourceId", { get: trap })])
    assert.equal(await save(request), "unchanged");
  authority.authenticatedOwnerId = null;
  assert.equal(await save(approval), "unchanged");
  assert.equal(state.attempts, 0);
});

test("a wait cannot replace the request or bypass current policy and time", async () => {
  const { save, state } = fixture();
  const request = { ...approval };
  state.wait = () => Object.assign(request, rejection);
  assert.equal(await save(request), "saved");
  for (const change of [{ time: 100 }, { policy: 4 }]) {
    const f = fixture();
    f.state.wait = (n) => { if (n === 3) Object.assign(f.state, change); };
    assert.equal(await f.save(approval), "unchanged");
    assert.equal(f.state.calls.length, 3);
    const late = fixture();
    late.state.wait = (n) => { if (n === 4) Object.assign(late.state, change); };
    assert.equal(await late.save(approval), "unconfirmed");
    assert.equal(late.state.rollbacks, 1);
  }
});

test("missing, stale, changed, rejected, withdrawn or duplicate records never trigger a write", async () => {
  for (const change of [
    { heads: [] }, { heads: [[owner, "sample", 2]] }, { revisions: [] },
    { revisions: [[...Object.values(binding), "Edited", null, null, null, null, null, false, false, false]] },
    ...[approval, rejection, withdrawal].map((row) => ({ reviews: [Object.values(row)] })),
    { reviews: [Object.values(approval), Object.values(rejection)] },
  ]) {
    const { state, save } = fixture();
    Object.assign(state, change);
    assert.equal(await save(approval), "unchanged");
    assert.ok(state.calls.every(({ sql }) => sql.startsWith("select")));
  }
});

test("pending rejection and withdrawal after expiry and policy change update only the locked row", async () => {
  for (const [before, next] of [[{ ...rejection, decision: "pending" }, rejection], [approval, withdrawal]]) {
    const { save, state } = fixture();
    state.reviews = [Object.values(before)];
    state.returned = [Object.values(next)];
    if (next === withdrawal) Object.assign(state, { time: 101, policy: 4 });
    assert.equal(await save(next), "saved");
    assert.match(state.calls[3].sql, /^update .*clock_timestamp\(\).* where .* returning /);
    assert.deepEqual(state.calls[3].params.slice(-4), [owner, "sample", 1, before.decision]);
  }
});

test("missing, extra or wrong RETURNING rows abort and uncertain commit is never retried", async () => {
  for (const returned of [[], [Object.values(rejection)], [Object.values(approval), Object.values(approval)],
    [Object.values({ ...approval, sourceId: "different" })]]) {
    const { save, state } = fixture();
    state.returned = returned;
    assert.equal(await save(approval), "unconfirmed");
    assert.equal(state.rollbacks, 1);
    assert.equal(state.commits, 0);
  }
  const { save, state } = fixture();
  state.lost = true;
  assert.equal(await save(approval), "unconfirmed");
  assert.equal(state.attempts, 1);
  assert.equal(state.commits, 1);
});
