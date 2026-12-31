import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { coordinateCreativeReferenceDecision } from "../src/server/ai/creative-reference-coordinator.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";

const owner = "synthetic";
const binding = {
  ownerId: owner, sourceId: "sample", revision: 1, project: "cloud-x", purpose: "creative-inspiration",
  policyRevision: 3, fingerprint: inspectCreativeMaterial({ text: "Scene" }).fingerprint,
  rights: "observation-only", effectiveAt: 10, expiresAt: 100,
};
const approval = { ...binding, decision: "approved", observation: "callback" };
const rejection = { ...binding, decision: "rejected", observation: null };
const head = [owner, binding.sourceId, binding.revision];
const verified = ["begin", "head", "revision", "review", "insert", "end", "reader", "select"];

function fixture() {
  const calls = [];
  const authority = { authenticatedOwnerId: owner, policyRevision: () => 3, now: () => 50 };
  const state = { head, current: binding, review: approval, lost: true };
  const writer = drizzle(async (sql) => {
    if (sql.startsWith("insert")) {
      calls.push("insert");
      return { rows: [Object.values(approval)] };
    }
    if (sql.includes("creative_reference_heads")) {
      calls.push("head");
      return { rows: [state.head] };
    }
    if (sql.includes("creative_reference_revisions")) {
      calls.push("revision");
      return { rows: [[...Object.values(binding), "Scene", null, null, null, null, null, false, false, false]] };
    }
    calls.push("review");
    return { rows: [] };
  });
  const transaction = async (work) => {
    calls.push("begin");
    try {
      const result = await work(writer);
      if (state.lost && result === "saved") throw new Error("lost acknowledgement");
      return result;
    } finally {
      calls.push("end");
    }
  };
  const freshReader = () => {
    calls.push("reader");
    if (state.unavailable) throw new Error("private connection error");
    return drizzle(async (sql, params) => {
      calls.push(sql.split(" ")[0]);
      state.params = params;
      if (state.failed) throw new Error("private read error");
      const current = state.current;
      return { rows: [[owner, current.sourceId, current.revision, ...Object.values(current),
        ...Object.values(state.review)]] };
    });
  };
  const save = (input) => coordinateCreativeReferenceDecision(transaction, freshReader, authority, input);
  return { save, calls, authority, state };
}

test("confirmed save and stale revision never acquire a reader", async () => {
  const saved = fixture();
  saved.state.lost = false;
  assert.deepEqual(await saved.save(approval), { status: "saved" });
  assert.deepEqual(saved.calls, verified.slice(0, 6));

  const stale = fixture();
  stale.state.head = [owner, binding.sourceId, 2];
  assert.deepEqual(await stale.save(approval), { status: "unchanged" });
  assert.deepEqual(stale.calls, ["begin", "head", "end"]);
});

test("lost confirmation checks the original owner and attempt once after transaction exit", async () => {
  const { save, calls, authority, state } = fixture();
  const input = { ...approval };
  const result = save(input);
  authority.authenticatedOwnerId = "other";
  Object.assign(input, rejection, { ownerId: "other", sourceId: "changed", revision: 2 });
  assert.deepEqual(await result, { status: "unconfirmed", evidence: "match" });
  assert.deepEqual(calls, verified);
  assert.deepEqual(state.params, [owner, binding.sourceId, 2]);
});

test("a conflicting decision or newer head supersedes the uncertain approval", async () => {
  for (const change of [{ review: rejection }, { current: { ...binding, revision: 2 },
    review: { ...approval, revision: 2 } }]) {
    const { save, calls, state } = fixture();
    Object.assign(state, change);
    assert.deepEqual(await save(approval), { status: "unconfirmed", evidence: "changed" });
    assert.deepEqual(calls, verified);
  }
});

test("reader acquisition and query failures remain unknown without replay", async () => {
  for (const error of ["unavailable", "failed"]) {
    const { save, calls, state } = fixture();
    state[error] = true;
    assert.deepEqual(await save(approval), { status: "unconfirmed", evidence: "unknown" });
    assert.deepEqual(calls, error === "failed" ? verified : verified.slice(0, -1));
  }
});

test("wrong owner, missing identity and unsafe requests never touch either dependency", async () => {
  const { save, calls, authority } = fixture();
  const trap = () => assert.fail("unsafe access");
  for (const input of [{ ...approval, ownerId: "other" }, new Proxy(approval, { ownKeys: trap }),
    Object.defineProperty({ ...approval }, "decision", { get: trap }),
    Object.defineProperty({ ...approval }, "extra", { value: 1 }), Object.create(approval)]) {
    assert.deepEqual(await save(input), { status: "unchanged" });
  }
  authority.authenticatedOwnerId = null;
  assert.deepEqual(await save(approval), { status: "unchanged" });
  assert.deepEqual(calls, []);
});
