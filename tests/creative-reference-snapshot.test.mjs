import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";
import { readCreativeReferenceTechniques } from "../src/server/ai/creative-reference-snapshot.ts";
import { inspectCreativeMaterial } from "../src/server/ai/creative-references.ts";

const owner = "synthetic:owner";
const now = Date.now();
const key = ["owner_id", "source_id", "revision"];
const grant = [...key, "project", "purpose", "policy_revision", "rights", "effective_at", "expires_at", "fingerprint"];
const channels = ["text", "reply", "caption", "ocr", "metadata", "suggestion"];
const headTable = "creative_reference_heads";
const revisionTable = "creative_reference_revisions";
const reviewTable = "creative_reference_reviews";
const fields = [
  [headTable, key],
  [revisionTable, [...grant, ...channels, "revoked", "deleted", "quarantined"]],
  [reviewTable, [...grant, "decision", "observation"]],
];

function fixture(source = "sample", revision = 1, material = { ocr: "Synthetic scene" }) {
  const head = { owner_id: owner, source_id: source, revision };
  const binding = {
    ...head, project: "cloud-x", purpose: "creative-inspiration", policy_revision: 3,
    rights: "observation-only", effective_at: String(now - 60000), expires_at: String(now + 60000),
    fingerprint: inspectCreativeMaterial(material).fingerprint,
  };
  return {
    head,
    revision: { ...binding, ...material, revoked: false, deleted: false, quarantined: false },
    review: { ...binding, decision: "approved", observation: "callback" },
  };
}

// Only the executor is synthetic. Drizzle compiles the statement and maps the
// positional driver values (including bigint strings and SQL nulls) itself.
function offline(rows) {
  const calls = [];
  const query = drizzle(async (sql, params, method) => {
    calls.push({ sql, params, method });
    if (rows instanceof Error) throw rows;
    const data = typeof rows === "function" ? rows() : rows;
    return {
      rows: data.map(({ head, revision, review }) => {
        const parts = [head, revision, review];
        return fields.flatMap(([, names], i) => names.map((name) => parts[i]?.[name] ?? null));
      }),
    };
  });
  return { calls, read: (id = owner) => readCreativeReferenceTechniques(query, id, 3, now) };
}

test("one parameterised owner SELECT with only exact left joins, explicit fields and overflow limit", async () => {
  const { read, calls } = offline([]);
  await read();
  assert.equal(calls.length, 1);
  const [{ sql, params, method }] = calls;
  assert.equal(method, "all");
  assert.deepEqual(params, [owner, 101]);
  assert.ok(!sql.includes(owner));
  const columns = fields.flatMap(([table, names]) => names.map((name) => table + "." + name));
  const join = (table) => "left join " + table + " on " +
    key.map((name) => headTable + "." + name + " = " + table + "." + name).join(" and ");
  const expected = [
    "select " + columns.join(", "), "from " + headTable, join(revisionTable), join(reviewTable),
    "where " + headTable + ".owner_id = $1 limit $2",
  ].join(" ");
  assert.equal(sql.replace(/["()]/g, "").replace(/\s+/g, " ").trim(), expected);
});

test("each call reads fresh heads and decisions without prior approval fallback", async () => {
  const rows = [fixture()];
  const { read, calls } = offline(rows);
  assert.deepEqual(await read(), ["callback"]);
  const previous = rows[0].review;
  rows[0] = fixture("sample", 2);
  const approval = rows[0].review;
  rows[0].review = previous;
  assert.deepEqual(await read(), []);
  rows[0].review = null;
  assert.deepEqual(await read(), []);
  rows[0].review = approval;
  assert.deepEqual(await read(), ["callback"]);
  rows[0].review = { ...approval, decision: "withdrawn", observation: null };
  assert.deepEqual(await read(), []);
  rows[0].review = approval;
  assert.deepEqual(await read(), ["callback"]);
  assert.equal(calls.length, 6);
  assert.equal(await readCurrentCreativeReferences(owner), null);
});

test("nullable channels and absent joins preserve unrelated eligible rows", async () => {
  const missing = fixture("missing");
  missing.revision = missing.review = null;
  const pending = fixture("pending");
  pending.review = null;
  const erased = fixture("erased");
  erased.revision.ocr = null;
  erased.revision.deleted = true;
  const rows = [missing, pending, erased];
  const { read } = offline(rows);
  assert.deepEqual(await read(), []);
  const valid = fixture("valid");
  rows.push(valid);
  assert.deepEqual(await read(), ["callback"]);
  valid.revision.ocr = "Changed";
  assert.deepEqual(await read(), []);
  const full = Object.fromEntries(channels.map((channel) => [channel, "Example " + channel]));
  rows[3] = fixture("full", 1, full);
  assert.deepEqual(await read(), ["callback"]);
});

test("a null observation is a present decision and cannot conceal a duplicate head", async () => {
  const pending = fixture();
  pending.review = { ...pending.review, observation: null, decision: "pending" };
  const orphan = { ...pending, revision: null };
  assert.deepEqual(await offline([fixture("other"), orphan]).read(), []);
  assert.deepEqual(await offline([fixture(), pending]).read(), []);
  assert.deepEqual(await offline([pending, fixture()]).read(), []);
  assert.deepEqual(await offline([fixture(), fixture("sample", 2)]).read(), []);
});

test("owner isolation and exact grant validation survive the driver projection", async () => {
  const { read, calls } = offline([fixture()]);
  assert.deepEqual(await read("another-owner"), []);
  assert.deepEqual(calls[0].params, ["another-owner", 101]);
  const changes = {
    owner_id: "other", source_id: "different", revision: 2, project: "other", purpose: "other",
    policy_revision: 4, rights: "other", effective_at: String(now - 1000),
    expires_at: String(now + 1000), fingerprint: "0".repeat(64),
  };
  for (const part of ["revision", "review"]) {
    for (const [field, value] of Object.entries(changes)) {
      const row = fixture();
      row[part][field] = value;
      assert.deepEqual(await offline([row]).read(), []);
    }
  }
});

test("100 rows are accepted but row 101 denies the whole snapshot without another read", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => fixture(String(i)));
  const { read, calls } = offline(rows);
  assert.deepEqual(await read(), ["callback"]);
  rows.push(fixture("extra"));
  assert.deepEqual(await read(), []);
  rows[100] = fixture("0");
  assert.deepEqual(await read(), []);
  assert.equal(calls.length, 3);
});

test("invalid trusted inputs never touch the query dependency", async () => {
  let reads = 0;
  const query = { select() { reads++; throw new Error("unexpected read"); } };
  for (const id of [null, "", 1, " ", "a".repeat(129), "owner'"]) {
    assert.deepEqual(await readCreativeReferenceTechniques(query, id, 3, now), []);
  }
  for (const value of [null, "3", 0, -1, 1.1, NaN, Infinity, 8640000000000001]) {
    assert.deepEqual(await readCreativeReferenceTechniques(query, owner, value, now), []);
    assert.deepEqual(await readCreativeReferenceTechniques(query, owner, 3, value), []);
  }
  assert.deepEqual(await readCreativeReferenceTechniques(query, owner, 2147483648, now), []);
  assert.equal(reads, 0);
});

test("read failure returns no previous result, error detail or retry", async () => {
  let available = true;
  const { read, calls } = offline(() => {
    if (!available) throw new Error("synthetic failure");
    return [fixture()];
  });
  assert.deepEqual(await read(), ["callback"]);
  available = false;
  assert.deepEqual(await read(), []);
  assert.equal(calls.length, 2);
  const unavailable = offline(new Error("synthetic failure"));
  assert.deepEqual(await unavailable.read(), []);
  assert.equal(unavailable.calls.length, 1);
});
