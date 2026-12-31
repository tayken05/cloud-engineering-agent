import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";
import { reconcileCreativeReferenceDecision as reconcile } from "../src/server/ai/creative-reference-reconciliation.ts";

const owner = "synthetic-owner";
const binding = {
  ownerId: owner, sourceId: "synthetic-source", revision: 2, project: "cloud-x", purpose: "creative-inspiration",
  policyRevision: 3, fingerprint: "a".repeat(64), rights: "observation-only", effectiveAt: 1, expiresAt: 2,
};
const approve = { ...binding, decision: "approved", observation: "callback" };
const reject = { ...binding, decision: "rejected", observation: null };
const withdraw = { ...binding, decision: "withdrawn", observation: null };
const key = ["ownerId", "sourceId", "revision"];
const grant = Object.keys(binding);
const review = [...grant, "decision", "observation"];

function row(decision = approve, revision = binding, head = binding) {
  const values = (object, fields) => fields.map((name) => object?.[name] ?? null);
  return [...values(head, key), ...values(revision, grant), ...values(decision, review)];
}

function fixture() {
  const state = { rows: [row()], calls: [] };
  const reader = drizzle(async (sql, params, method) => {
    state.calls.push({ sql, params, method });
    if (state.error) throw state.error;
    return { rows: state.rows };
  });
  return { state, check: (attempt, actor = owner) => reconcile(reader, actor, attempt) };
}

test("one parameterised read joins only current keys and retrieves no material", async () => {
  const { state, check } = fixture();
  assert.equal(await check(approve), "match");
  assert.equal(state.calls.length, 1);
  const [{ sql, params, method }] = state.calls;
  assert.deepEqual(params, [owner, binding.sourceId, 2]);
  assert.equal(method, "all");
  const heads = "creative_reference_heads";
  const revisions = "creative_reference_revisions";
  const reviews = "creative_reference_reviews";
  const column = (name) => name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
  const select = [[heads, key], [revisions, grant], [reviews, review]]
    .flatMap(([table, names]) => names.map((name) => table + "." + column(name))).join(", ");
  const join = (table) => "left join " + table + " on " +
    key.map(column).map((name) => heads + "." + name + " = " + table + "." + name).join(" and ");
  const expected = ["select " + select, "from " + heads, join(revisions), join(reviews),
    "where " + heads + ".owner_id = $1 and " + heads + ".source_id = $2 limit $3"].join(" ");
  assert.equal(sql.replace(/["()]/g, "").replace(/\s+/g, " ").trim(), expected);
  assert.equal(await readCurrentCreativeReferences(owner), null);
});

test("invalid or foreign attempts give no existence signal and never access the reader", async () => {
  const { state, check } = fixture();
  const trap = () => assert.fail("unsafe read");
  for (const actor of [null, "other", 1, ""]) assert.equal(await check(approve, actor), "unknown");
  for (const value of [null, undefined, [], Object.create(approve), { ...approve, extra: true },
    Object.defineProperty({ ...approve }, "revision", { get: trap }),
    new Proxy(approve, { get: trap, ownKeys: trap, getPrototypeOf: trap })])
    assert.equal(await check(value), "unknown");
  for (const field of review) {
    const partial = { ...approve };
    delete partial[field];
    assert.equal(await check(partial), "unknown");
  }
  for (const patch of [
    { ownerId: "other" }, { sourceId: " " }, { sourceId: "x".repeat(129) }, { revision: "2" },
    { revision: 0 }, { project: "other" }, { purpose: "other" }, { rights: "other" },
    { policyRevision: 2147483648 }, { policyRevision: 1.5 }, { fingerprint: "A".repeat(64) },
    { effectiveAt: 0 }, { expiresAt: 1 }, { expiresAt: 8640000000000001 }, { expiresAt: NaN },
    { decision: "pending", observation: null }, { decision: "withdrawn" }, { decision: "rejected" },
    { observation: "unlisted" }, { observation: null },
  ]) assert.equal(await check({ ...approve, ...patch }), "unknown");
  assert.equal(state.calls.length, 0);
});

test("capture precedes the await and each check observes fresh state including expired grants", async () => {
  const { state, check } = fixture();
  const mutable = { ...approve };
  const pending = check(mutable);
  Object.assign(mutable, withdraw);
  assert.equal(await pending, "match");
  for (const decision of [reject, withdraw, { ...approve, observation: "quiet_ending" }]) {
    state.rows = [row(decision)];
    assert.equal(await check(approve), "changed");
    assert.equal(await check(decision), "match");
  }
  assert.equal(state.calls.length, 7);
});

test("a fresh revision supersedes the attempt but stale joins cannot establish a match", async () => {
  const { state, check } = fixture();
  const next = { ...binding, revision: 3 };
  state.rows = [row(null, next, next)];
  assert.equal(await check(approve), "changed");
  state.rows = [row({ ...approve, revision: 3 }, next, next)];
  assert.equal(await check(approve), "changed");
  for (const rows of [[], [row(null)], [row(approve, null)], [row(approve, binding, next)],
    [row(approve, next, next)], [row(), row()], [row(), row(withdraw)],
    [row({ ...reject, decision: "pending" })], [row({ ...approve, observation: null })]]) {
    state.rows = rows;
    assert.equal(await check(approve), "unknown");
  }
});

test("a mismatch anywhere in a stored immutable binding is inconclusive", async () => {
  const { state, check } = fixture();
  for (const [field, value] of Object.entries({
    ownerId: "other", sourceId: "other", revision: 1, project: "other", purpose: "other", policyRevision: 4,
    fingerprint: "b".repeat(64), rights: "other", effectiveAt: 2, expiresAt: 3,
  })) {
    const wrong = { ...binding, [field]: value };
    const wrongReview = { ...approve, [field]: value };
    for (const result of [row(wrongReview), row(approve, wrong), row(wrongReview, wrong)]) {
      state.rows = [result];
      assert.equal(await check(approve), "unknown");
    }
  }
});

test("failed read returns only unknown without retrying or caching a prior match", async () => {
  const { state, check } = fixture();
  assert.equal(await check(approve), "match");
  state.error = new Error("synthetic private error");
  assert.equal(await check(approve), "unknown");
  assert.equal(state.calls.length, 2);
});
