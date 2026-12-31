import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { approvedMigrationHistory } from "../scripts/migration-history-guard.mjs";
import { creativeTechnique } from "../src/features/ai-content/creative-techniques.ts";
import { readCurrentCreativeReferences } from "../src/server/ai/creative-reference-reader.ts";
import { inspectCreativeMaterial, selectCreativeReferences } from "../src/server/ai/creative-references.ts";
import * as schema from "../src/server/db/schema.ts";

const { generateDrizzleJson, generateMigration } = createRequire(import.meta.url)("drizzle-kit/api");
const read = (name) => readFileSync(new URL("../drizzle/" + name, import.meta.url), "utf8");
const previous = JSON.parse(read("meta/0007_snapshot.json"));
const snapshot = JSON.parse(read("meta/0008_snapshot.json"));
const sql = read("0008_creative_reference_storage.sql");
const revisions = snapshot.tables["public.creative_reference_revisions"];
const reviews = snapshot.tables["public.creative_reference_reviews"];
const heads = snapshot.tables["public.creative_reference_heads"];
const channels = ["text", "reply", "caption", "ocr", "metadata", "suggestion"];
const key = ["owner_id", "source_id", "revision"];
const binding = [...key, "project", "purpose", "policy_revision", "fingerprint", "rights", "effective_at", "expires_at"];

test("0008 only adds the three private tables and matches fresh Drizzle DDL", async () => {
  const { entries } = JSON.parse(read("meta/_journal.json"));
  assert.equal(approvedMigrationHistory.length, 8);
  assert.equal(entries.length, 9);
  for (const [idx, item] of approvedMigrationHistory.entries()) {
    assert.deepEqual(entries[idx], { idx, tag: item.tag, when: item.timestamp, version: "7", breakpoints: true });
  }
  assert.equal(entries[8].idx, 8);
  assert.equal(entries[8].tag, "0008_creative_reference_storage");
  assert.ok(entries[8].when > entries[7].when);
  assert.equal(snapshot.prevId, previous.id);
  const old = structuredClone(snapshot);
  for (const table of [heads, revisions, reviews]) {
    assert.equal(table.isRLSEnabled, true);
    assert.deepEqual(table.policies, {});
    delete old.tables["public." + table.name];
  }
  assert.deepEqual({ ...old, id: previous.id, prevId: previous.prevId }, previous);
  const generated = generateDrizzleJson(schema);
  assert.deepEqual(JSON.parse(JSON.stringify(generated.tables)), snapshot.tables);
  const statements = sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean);
  assert.equal(statements.length, 8);
  assert.deepEqual(
    statements,
    (await generateMigration(previous, snapshot)).map((s) => s.trim()),
  );
  assert.doesNotMatch(sql, /\b(?:GRANT|POLICY|DROP|TRUNCATE|INSERT|REVOKE|neon_auth)\b/i);
});

test("one head per owner and source, one decision per exact revision with no cross-scope links", () => {
  assert.deepEqual(heads.compositePrimaryKeys.creative_head_pk.columns, key.slice(0, 2));
  assert.deepEqual(revisions.compositePrimaryKeys.creative_revision_pk.columns, key);
  assert.deepEqual(reviews.compositePrimaryKeys.creative_review_pk.columns, key);
  assert.deepEqual(revisions.uniqueConstraints.creative_revision_binding.columns, binding);
  for (const [table, name, columns] of [
    [heads, "creative_head_revision_fk", key],
    [reviews, "creative_review_binding_fk", binding],
  ]) {
    const fk = table.foreignKeys[name];
    assert.equal(fk.tableTo, revisions.name);
    assert.deepEqual(fk.columnsFrom, columns);
    assert.deepEqual(fk.columnsTo, columns);
    assert.equal(fk.onDelete, "restrict");
    assert.equal(fk.onUpdate, "no action");
    for (const column of columns) {
      assert.ok(table.columns[column].notNull && revisions.columns[column].notNull);
      assert.equal(table.columns[column].type, revisions.columns[column].type);
      assert.equal(table.columns[column].default, undefined);
    }
  }
  assert.deepEqual(Object.keys(reviews.columns), [...binding, "decision", "observation", "created_at", "updated_at"]);
  assert.deepEqual(Object.keys(heads.columns), key);
});

test("scope, expiry, erasure and quarantine checks are present in the emitted schema", () => {
  const checks = revisions.checkConstraints;
  const scope = checks.creative_revision_scope.value;
  for (const expression of [
    "\"project\" = 'cloud-x'",
    "\"purpose\" = 'creative-inspiration'",
    '"policy_revision" > 0',
    '"revision" > 0',
    "\"fingerprint\" ~ '^[0-9a-f]{64}$'",
  ])
    assert.ok(scope.includes(expression));
  const grant = checks.creative_revision_grant.value;
  assert.match(grant, /rights" = 'observation-only'.*effective_at" > 0/);
  assert.match(grant, /effective_at" < .*expires_at" AND .*expires_at" <= 8640000000000000/);
  assert.equal(revisions.columns.quarantined.default, true);
  for (const flag of ["quarantined", "revoked", "deleted"]) assert.equal(revisions.columns[flag].notNull, true);
  const rule = checks.creative_revision_material.value
    .replaceAll('"creative_reference_revisions".', "")
    .replaceAll('"', "")
    .replace(/\s+/g, " ");
  assert.ok(rule.includes("WHEN revoked OR deleted THEN num_nonnulls(" + channels.join(", ") + ") = 0"));
  assert.ok(rule.includes("ELSE num_nonnulls(text, reply, caption, ocr) > 0"));
  assert.ok(rule.includes("char_length(concat(" + channels.join(", ") + ")) <= 8192"));
  for (const channel of channels) {
    assert.equal(revisions.columns[channel].type, "varchar(4096)");
    assert.equal(revisions.columns[channel].notNull, false);
    assert.ok(checks["creative_revision_" + channel + "_nonblank"].value.includes("[^[:space:]]"));
  }
});

test("no automatic approval or arbitrary observation can be declared", () => {
  assert.equal(reviews.columns.decision.notNull, true);
  for (const field of ["observation", "decision"]) assert.equal(reviews.columns[field].default, undefined);
  const rule = reviews.checkConstraints.creative_review_decision.value;
  assert.match(rule, /decision" = 'approved' AND .*observation" IS NOT NULL AND .*observation" IN/);
  assert.match(rule, /decision" IN \('pending', 'rejected', 'withdrawn'\) AND .*observation" IS NULL/);
  const labels = [...rule.split(" IN")[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(labels, ["delayed_reveal", "visual_contrast", "rhythm_shift", "callback", "quiet_ending"]);
  for (const label of labels) assert.equal(creativeTechnique(label), label);
  assert.equal(creativeTechnique("publish"), undefined);
});

// Synthetic projection only. Use the head even if it is deleted or lacks a decision.
// Never select the newest approved review as a substitute for the current revision.
test("synthetic stored rows map to the real selector without stale approval fallback", async () => {
  const scope = { ownerId: "owner", project: "cloud-x", purpose: "creative-inspiration", policyRevision: 1 };
  const material = { text: "A quiet pause before the ending." };
  const { fingerprint } = inspectCreativeMaterial(material);
  const grant = {
    ...scope,
    sourceId: "example",
    revision: 1,
    rights: "observation-only",
    fingerprint,
    effectiveAt: Date.now() - 10000,
    expiresAt: Date.now() + 60000,
  };
  const source = { ...grant, ...material, deleted: false, revoked: false, quarantined: false };
  const review = { ...grant, observation: "callback", decision: "approved" };
  const head = { ownerId: scope.ownerId, sourceId: grant.sourceId, revision: 1 };
  const rows = [source],
    decisions = [review];
  const current = (row) => row.ownerId === head.ownerId && row.sourceId === head.sourceId && row.revision === head.revision;
  const read = () =>
    selectCreativeReferences(scope.ownerId, () => {
      const row = rows.find(current);
      if (!row) return null;
      const { sourceId, revision, rights, effectiveAt, expiresAt, deleted, revoked, quarantined } = row;
      const material = Object.fromEntries(channels.filter((k) => row[k] != null).map((k) => [k, row[k]]));
      return {
        ...scope,
        sources: [{ ...scope, sourceId, revision, rights, effectiveAt, expiresAt, deleted, revoked, quarantined, material }],
        reviews: decisions.filter(current),
      };
    });
  assert.equal(await readCurrentCreativeReferences(scope.ownerId), null);
  assert.deepEqual(await read(), ["callback"]);
  for (const change of [
    { quarantined: true },
    { text: "Changed" },
    { deleted: true, text: null },
    { revoked: true, text: null },
  ]) {
    rows[0] = { ...source, ...change };
    assert.deepEqual(await read(), []);
  }
  rows[0] = source;
  head.revision = 2;
  rows.push({ ...source, revision: 2 });
  assert.deepEqual(await read(), []);
  decisions.push({ ...review, revision: 2 });
  assert.deepEqual(await read(), ["callback"]);
  decisions[1] = { ...decisions[1], decision: "withdrawn", observation: null };
  assert.deepEqual(await read(), []);
  rows[1] = { ...rows[1], deleted: true, text: null };
  assert.deepEqual(await read(), []);
});
