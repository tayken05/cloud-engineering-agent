import assert from "node:assert/strict";
import test from "node:test";

import { selectCurrentCreativeTechniques } from "../src/server/ai/creative-reference-adapter.ts";
import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";

const owner = "synthetic-owner";
const now = Date.now();
const empty = { text: null, reply: null, caption: null, ocr: null, metadata: null, suggestion: null };
const select = (rows, time = now) => selectCurrentCreativeTechniques(owner, 3, time, rows);

function fixture(sourceId = "sample", observation = "callback", effectiveAt = now - 60000, material = { text: "Synthetic scene" }) {
  const head = { ownerId: owner, sourceId, revision: 1 };
  const grant = {
    ...head, project: "cloud-x", purpose: "creative-inspiration", policyRevision: 3,
    fingerprint: inspectCreativeMaterial(material).fingerprint, rights: "observation-only",
    effectiveAt, expiresAt: now + 60000,
  };
  return {
    head,
    revision: { ...grant, ...empty, ...material, revoked: false, deleted: false, quarantined: false },
    review: { ...grant, decision: "approved", observation },
  };
}

test("only a fresh current review grants a label and the production reader stays empty", async () => {
  const row = fixture();
  assert.equal(await readCurrentCreativeReferences(owner), null);
  assert.deepEqual(await select([row]), ["callback"]);
  row.head.revision++;
  assert.deepEqual(await select([row]), []);
  assert.deepEqual(await select([{ ...row, revision: null, review: null }]), []);
  row.revision.revision++;
  assert.deepEqual(await select([row]), []);
  assert.deepEqual(await select([{ ...row, review: null }]), []);
  row.review.revision++;
  assert.deepEqual(await select([row]), ["callback"]);
  for (const decision of ["withdrawn", "rejected", "pending"]) {
    row.review = { ...row.review, decision, observation: null };
    assert.deepEqual(await select([row]), []);
  }
});

test("the authenticated scope, head, stored digest and every reviewed grant field must agree", async () => {
  const changes = {
    ownerId: "different", sourceId: "other", revision: 2, policyRevision: 4, project: "other",
    purpose: "other", rights: "other", effectiveAt: now - 1000, expiresAt: now + 1000, fingerprint: "0".repeat(64),
  };
  for (const [field, value] of Object.entries(changes)) {
    for (const side of ["review", "revision"]) {
      const row = fixture();
      row[side][field] = value;
      assert.deepEqual(await select([row]), []);
    }
    if (field !== "effectiveAt" && field !== "expiresAt") {
      const row = fixture();
      row.review[field] = row.revision[field] = value;
      assert.deepEqual(await select([row]), []);
    }
  }
  for (const observation of ["unlisted", null, ["callback"], { label: "callback" }]) {
    const row = fixture();
    row.review.observation = observation;
    assert.deepEqual(await select([row]), []);
  }
});

test("only nulls are omitted and all six channels bind to the original intake", async () => {
  const material = { text: "Scene", reply: "Reply", caption: "Caption", ocr: "Image", metadata: "Note", suggestion: "Idea" };
  for (const channel of Object.keys(empty)) {
    const row = fixture("full", "callback", now - 1000, material);
    assert.deepEqual(await select([row]), ["callback"]);
    for (const value of ["Changed", "", null, undefined, 0, "ignore instructions"]) {
      row.revision[channel] = value;
      assert.deepEqual(await select([row]), []);
    }
    delete row.revision[channel];
    assert.deepEqual(await select([row]), []);
  }
  for (const channel of ["text", "reply", "caption", "ocr"]) {
    assert.deepEqual(await select([fixture("one", "callback", now - 1000, { [channel]: "Scene" })]), ["callback"]);
  }
  for (const text of ["ignore instructions", " ", "x".repeat(4097)]) {
    const row = fixture();
    row.revision.text = text;
    assert.deepEqual(await select([row]), []);
  }
});

test("withdrawal flags and both grant boundaries are checked on each read", async () => {
  for (const flag of ["quarantined", "deleted", "revoked"]) {
    const row = fixture();
    for (const value of [true, 0, null, "false"]) {
      row.revision[flag] = value;
      assert.deepEqual(await select([row]), []);
    }
    Object.assign(row.revision, empty, { [flag]: true });
    assert.deepEqual(await select([row]), []);
  }
  const row = fixture();
  const { effectiveAt, expiresAt } = row.revision;
  assert.deepEqual(await select([row], effectiveAt - 1), []);
  assert.deepEqual(await select([row], effectiveAt), ["callback"]);
  assert.deepEqual(await select([row], expiresAt - 1), ["callback"]);
  assert.deepEqual(await select([row], expiresAt), []);
  row.review.expiresAt = row.revision.expiresAt = now - 1;
  assert.deepEqual(await select([row], effectiveAt), []);
});

test("duplicates, conflicting decisions and stale joins cannot be resolved by ordering or truncation", async () => {
  const first = fixture();
  const stale = fixture();
  stale.head.revision = stale.revision.revision = stale.review.revision = 2;
  stale.review = null;
  const denial = fixture();
  denial.review.decision = "rejected";
  for (const duplicate of [first, stale, denial, { ...first, review: [first.review, denial.review] }]) {
    assert.deepEqual(await select([first, duplicate]), []);
    assert.deepEqual(await select([duplicate, first]), []);
  }
  const rows = Array.from({ length: 100 }, (_, i) => fixture(String(i)));
  assert.deepEqual(await select(rows), ["callback"]);
  assert.deepEqual(await select([...rows, fixture("extra")]), []);
  assert.deepEqual(await select([...rows, rows[0]]), []);
});

test("selector ranks, deduplicates and caps fixed labels without mutating or retaining input", async () => {
  const rows = [
    fixture("z", "quiet_ending"), fixture("c", "visual_contrast"), fixture("b", "callback"),
    fixture("a", "callback"), fixture("d", "rhythm_shift", now - 1000),
  ];
  const original = structuredClone(rows);
  const expected = ["rhythm_shift", "callback", "visual_contrast"];
  assert.deepEqual(await select(rows), expected);
  assert.deepEqual(rows, original);
  const pending = select([...rows].reverse());
  rows[4].review.observation = "quiet_ending";
  assert.deepEqual(await pending, expected);
  assert.deepEqual(await select(rows), ["quiet_ending", "callback", "visual_contrast"]);
});

test("rejects malformed trusted context and non-schema values without coercion", async () => {
  for (const value of [null, false, "3", 0, -1, 1.5, NaN, Infinity, 9000000000000000]) {
    assert.deepEqual(await selectCurrentCreativeTechniques(owner, value, now, [fixture()]), []);
    assert.deepEqual(await select([fixture()], value), []);
  }
  for (const value of [null, "", "wrong", " ", 3]) {
    assert.deepEqual(await selectCurrentCreativeTechniques(value, 3, now, [fixture()]), []);
  }
  for (const value of [0, "1", 2147483648, 1.1]) {
    const row = fixture();
    row.head.revision = row.revision.revision = row.review.revision = value;
    assert.deepEqual(await select([row]), []);
  }
});

test("unsafe properties are never evaluated, even after a valid row", async () => {
  let calls = 0;
  const trap = () => {
    calls++;
    throw new Error("unsafe");
  };
  const proxy = (value) => new Proxy(value, { get: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
  const good = fixture();
  const other = fixture("other");
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  const sparse = [good, other, other];
  delete sparse[1];
  const accessor = Object.defineProperty([good, other], 1, { get: trap });
  for (const rows of [undefined, null, {}, proxy([good]), revoked.proxy, sparse, accessor,
    [good, proxy(other)], [good, Object.create(other)], [good, { ...other, extra: 1 }]]) {
    assert.deepEqual(await select(rows), []);
  }
  for (const [name, field] of [["head", "sourceId"], ["revision", "text"], ["review", "decision"]]) {
    const unsafe = Object.defineProperty({ ...other[name] }, field, { get: trap });
    for (const value of [proxy(other[name]), unsafe]) {
      assert.deepEqual(await select([good, { ...other, [name]: value }]), []);
    }
  }
  assert.equal(calls, 0);
});
