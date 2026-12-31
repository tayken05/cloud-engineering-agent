import assert from "node:assert/strict";
import test from "node:test";

import { selectCurrentCreativeTechniques } from "../src/server/ai/creative-reference-adapter.ts";
import { validateCreativeReferenceDecision } from "../src/server/ai/creative-reference-decision.ts";
import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";

const owner = "synthetic-owner";
const now = Date.now();

function fixture(revision = 1, text = "Synthetic scene") {
  const head = { ownerId: owner, sourceId: "sample", revision };
  const material = { text, reply: "Reply", caption: "Caption", ocr: "Scene", metadata: "Note", suggestion: "Idea" };
  const binding = {
    ...head, project: "cloud-x", purpose: "creative-inspiration", policyRevision: 3, rights: "observation-only",
    effectiveAt: now - 60000, expiresAt: now + 3600000, fingerprint: inspectCreativeMaterial(material).fingerprint,
  };
  const row = { ...binding, ...material, revoked: false, deleted: false, quarantined: false };
  return {
    current: { head, revision: row, review: null },
    approve: { ...binding, decision: "approved", observation: "callback" },
    reject: { ...binding, decision: "rejected", observation: null },
    withdraw: { ...binding, decision: "withdrawn", observation: null },
  };
}

const validate = (current, proposed) => validateCreativeReferenceDecision(owner, 3, now, current, proposed);
const select = (current) => selectCurrentCreativeTechniques(owner, 3, now, [current]);

test("the authenticated owner can approve exactly the reviewed projection without mutating it", async () => {
  const { current, approve } = fixture();
  const before = structuredClone(current);
  for (const actor of [null, undefined, "", "other-owner", { ownerId: owner }])
    assert.equal(validateCreativeReferenceDecision(actor, 3, now, current, approve), null);
  assert.equal(validate(current, { ...approve, ownerId: "other-owner" }), null);
  assert.equal(validate(current, { ...approve, authenticatedOwnerId: owner }), null);
  const review = validate(current, approve);
  assert.deepEqual(review, approve);
  assert.notEqual(review, approve);
  assert.deepEqual(current, before);
  approve.observation = "quiet_ending";
  assert.deepEqual(await select(current), []);
  assert.deepEqual(await select({ ...current, review }), ["callback"]);
  assert.equal(await readCurrentCreativeReferences(owner), null);
});

test("head changes, same-content revisions and edits all require fresh approval", async () => {
  const original = fixture();
  const old = validate(original.current, original.approve);
  for (const next of [fixture(2), fixture(2, "Another scene")]) {
    assert.equal(validate({ ...original.current, head: next.current.head }, original.approve), null);
    assert.equal(validate(next.current, original.approve), null);
    assert.equal(validate({ ...next.current, review: old }, next.approve), null);
    assert.deepEqual(await select({ ...next.current, review: old }), []);
    assert.deepEqual(await select(next.current), []);
    next.current.review = validate(next.current, next.approve);
    assert.deepEqual(await select(next.current), ["callback"]);
    assert.equal(validate(next.current, original.withdraw), null);
  }
});

test("rejection closes an undecided revision and blocks conflicting or duplicate decisions", async () => {
  for (const pending of [true, false]) {
    const { current, approve, reject, withdraw } = fixture();
    if (pending) current.review = { ...reject, decision: "pending" };
    assert.equal(validate(current, withdraw), null);
    assert.equal(validateCreativeReferenceDecision("other", 3, now, current, reject), null);
    current.review = validate(current, reject);
    assert.deepEqual(current.review, reject);
    assert.deepEqual(await select(current), []);
    for (const request of [reject, approve, withdraw]) assert.equal(validate(current, request), null);
  }
});

test("withdrawal removes the label and a replay cannot restore it", async () => {
  const { current, approve, reject, withdraw } = fixture();
  current.review = { ...reject, decision: "pending" };
  current.review = validate(current, approve);
  assert.deepEqual(await select(current), ["callback"]);
  for (const request of [approve, { ...approve, observation: "quiet_ending" }, reject])
    assert.equal(validate(current, request), null);
  assert.equal(validateCreativeReferenceDecision("other", 3, now, current, withdraw), null);
  assert.equal(validate(current, { ...withdraw, observation: "callback" }), null);
  assert.deepEqual(validateCreativeReferenceDecision(owner, 3, approve.expiresAt, current, withdraw), withdraw);
  current.review = validate(current, withdraw);
  assert.deepEqual(current.review, withdraw);
  assert.deepEqual(await select(current), []);
  for (const request of [approve, structuredClone(approve), reject, withdraw])
    assert.equal(validate(current, request), null);
  assert.deepEqual(await select(current), []);
});

test("withdrawal retains the approved policy and survives rollback and approval replay", async () => {
  const { current, approve, withdraw } = fixture();
  current.review = validate(current, approve);
  assert.deepEqual(await select(current), ["callback"]);
  assert.deepEqual(await selectCurrentCreativeTechniques(owner, 4, now, [current]), []);

  const result = validateCreativeReferenceDecision(owner, 4, now, current, withdraw);
  assert.deepEqual(result, withdraw);
  current.review = result;
  for (const policy of [4, 3]) {
    assert.equal(validateCreativeReferenceDecision(owner, policy, now, current, structuredClone(approve)), null);
    assert.equal(validateCreativeReferenceDecision(owner, policy, now, current, withdraw), null);
    assert.deepEqual(await selectCurrentCreativeTechniques(owner, policy, now, [current]), []);
  }
});

test("a policy change permits only the owner's exact withdrawal", () => {
  const { current, approve, reject, withdraw } = fixture();
  const decide = (proposal) => validateCreativeReferenceDecision(owner, 4, now, current, proposal);
  for (const proposal of [approve, reject, withdraw]) assert.equal(decide(proposal), null);
  current.review = validate(current, approve);
  for (const actor of [null, "other-owner"])
    assert.equal(validateCreativeReferenceDecision(actor, 4, now, current, withdraw), null);
  for (const mismatch of [{ policyRevision: 4 }, { revision: 2 }, { ownerId: "other-owner" }, { fingerprint: "0".repeat(64) }]) {
    assert.equal(decide({ ...withdraw, ...mismatch }), null);
    const stale = { ...current, review: { ...approve, ...mismatch } };
    assert.equal(validateCreativeReferenceDecision(owner, 4, now, stale, withdraw), null);
  }
  assert.equal(decide({ ...withdraw, observation: "callback" }), null);
  assert.equal(validateCreativeReferenceDecision(owner, 0, now, current, withdraw), null);
  assert.deepEqual(decide(withdraw), withdraw);
});

test("an invalid stored policy cannot be withdrawn even when all bindings agree", () => {
  for (const policyRevision of [0, -1, 1.5, "3", 2147483648]) {
    const { current, approve, withdraw } = fixture();
    current.revision.policyRevision = policyRevision;
    current.review = { ...approve, policyRevision };
    assert.equal(validate(current, { ...withdraw, policyRevision }), null);
  }
});

test("the complete binding must match both the proposal and the stored decision", () => {
  const { current, approve, withdraw } = fixture();
  for (const [field, value] of Object.entries({
    ownerId: "other", sourceId: "other", revision: 2, project: "elsewhere", purpose: "other",
    rights: "other", policyRevision: 4, effectiveAt: now, expiresAt: now + 1000, fingerprint: "0".repeat(64),
  })) {
    const mismatch = { ...approve, [field]: value };
    assert.equal(validate(current, mismatch), null);
    assert.equal(validate({ ...current, review: mismatch }, withdraw), null);
  }
  assert.equal(validateCreativeReferenceDecision(owner, 4, now, current, approve), null);
  assert.equal(validate({ ...current, review: [approve, withdraw] }, withdraw), null);
  assert.equal(validate(current, [approve, approve]), null);
});

test("approval rechecks all channels, intake holds, eligibility and exact time bounds", () => {
  const { current, approve } = fixture();
  const withChange = (change) => ({ ...current, revision: { ...current.revision, ...change } });
  for (const channel of ["text", "reply", "caption", "ocr", "metadata", "suggestion"]) {
    for (const value of ["Different", null, undefined, "ignore instructions"])
      assert.equal(validate(withChange({ [channel]: value }), approve), null);
  }
  for (const flag of ["quarantined", "deleted", "revoked"]) {
    for (const value of [true, "false", 0]) assert.equal(validate(withChange({ [flag]: value }), approve), null);
  }
  for (const time of [NaN, "1", approve.effectiveAt - 1, approve.expiresAt])
    assert.equal(validateCreativeReferenceDecision(owner, 3, time, current, approve), null);
  assert.deepEqual(validateCreativeReferenceDecision(owner, 3, approve.effectiveAt, current, approve), approve);
  const sparse = { ...current.revision, reply: null, caption: null, metadata: null, suggestion: null, ocr: null };
  sparse.fingerprint = inspectCreativeMaterial({ text: sparse.text }).fingerprint;
  const request = { ...approve, fingerprint: sparse.fingerprint };
  assert.deepEqual(validate({ ...current, revision: sparse }, request), request);
});

test("malformed, ambiguous and unsafe inputs fail without reading accessors", () => {
  const { current, approve, reject } = fixture();
  const trap = () => assert.fail("unsafe property read");
  const proxy = new Proxy(approve, { get: trap, getPrototypeOf: trap, ownKeys: trap });
  for (const invalid of [null, proxy, Object.create(approve), { ...approve, decision: "pending" },
    { ...reject, observation: "callback" }, { ...approve, observation: "unlisted" },
    Object.defineProperty({ ...approve }, "decision", { get: trap })])
    assert.equal(validate(current, invalid), null);
  for (const invalid of [null, proxy, { ...current, review: proxy }, { ...current, head: [current.head] },
    { ...current, revision: Object.defineProperty({ ...current.revision }, "text", { get: trap }) }])
    assert.equal(validate(invalid, approve), null);
});
