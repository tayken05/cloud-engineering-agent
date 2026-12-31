import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { validateContentWorkspaceMigration } from "../scripts/content-workspace-migration-guard.mjs";
import { validateAiContentMigration } from "../scripts/ai-content-migration-guard.mjs";
import { validateAiVisualMigration } from "../scripts/ai-visual-migration-guard.mjs";
import { validateIntelligentNewsroomMigration } from "../scripts/intelligent-newsroom-migration-guard.mjs";
import { approvedMigrationHistory, migrationHistoryMatches } from "../scripts/migration-history-guard.mjs";

const read = (file) => fs.readFileSync(new URL("../drizzle/" + file, import.meta.url));
const current = JSON.parse(read("meta/_journal.json"));
const historical = {
  dialect: "postgresql",
  version: "7",
  entries: approvedMigrationHistory.map(({ tag, timestamp }, idx) => ({
    idx,
    version: "7",
    when: timestamp,
    tag,
    breakpoints: true,
  })),
};
const prepared = read("0008_creative_reference_storage.sql");
const targets = [
  ["0004_content_workspace", validateContentWorkspaceMigration, 31],
  ["0005_ai_content_generation", validateAiContentMigration, 18],
  ["0006_ai_visual_content", validateAiVisualMigration, 10],
  ["0007_intelligent_newsroom", validateIntelligentNewsroomMigration, 3],
];

for (const [tag, validate, count] of targets) {
  const sql = read(tag + ".sql").toString("utf8");

  test(tag + " accepts both reviewed journals and still checks the target SQL", () => {
    for (const journal of [historical, current]) {
      assert.equal(validate(sql, journal).statementCount, count);
      assert.throws(() => validate(sql + "\n", journal), /checksum/);
    }
  });

  test(tag + " rejects malformed journals and changes at every position", () => {
    const reject = (journal) => assert.throws(() => validate(sql, journal), /journal/);
    for (const journal of [
      null,
      undefined,
      "postgresql",
      {},
      [],
      { ...current, entries: null },
      { ...current, dialect: "sqlite" },
      { ...current, version: 7 },
      { ...current, extra: true },
      { ...current, entries: { length: 9 } },
      { ...current, entries: Array(9) },
    ])
      reject(journal);

    for (const journal of [historical, current]) {
      const entries = journal.entries;
      reject({ ...journal, entries: [...entries, entries[0]] });
      reject({ ...journal, entries: [...entries].reverse() });
      for (const [i, original] of entries.entries()) {
        for (const replacement of [
          null,
          entries[(i + 1) % entries.length],
          { ...original, tag: original.tag + "_altered" },
          { ...original, idx: i + 1 },
          { ...original, when: original.when + 1 },
          { ...original, version: "6" },
          { ...original, breakpoints: false },
          { ...original, extra: true },
        ])
          reject({ ...journal, entries: entries.with(i, replacement) });
        const sparse = [...entries];
        delete sparse[i];
        reject({ ...journal, entries: sparse });
        // Removing only 0008 produces the explicitly supported historical fixture.
        if (i !== 8) reject({ ...journal, entries: entries.toSpliced(i, 1) });
      }
    }
  });

  test(tag + " checks actual prepared bytes on every nine-entry read and fails closed", (t) => {
    const readFile = fs.readFileSync;
    const path = new URL("../drizzle/0008_creative_reference_storage.sql", import.meta.url);
    let data = prepared;
    const reads = t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (file?.href !== path.href) return readFile(file, ...args);
      if (!data) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return data;
    });
    assert.equal(validate(sql, current).statementCount, count);
    const changed = Buffer.from(prepared);
    changed[0] ^= 1;
    for (data of [changed, Buffer.concat([prepared, Buffer.from("\n")]), Buffer.alloc(0), null]) {
      assert.throws(() => validate(sql, current), /journal/);
    }
    const before = reads.mock.callCount();
    assert.equal(validate(sql, historical).statementCount, count);
    assert.equal(reads.mock.callCount(), before);
  });
}

test("repository validation cannot approve a ninth database row, even with the reviewed digest", () => {
  const live = approvedMigrationHistory.map(({ hash, timestamp }) => ({ hash, created_at: timestamp }));
  assert.equal(live.length, 8);
  assert.equal(migrationHistoryMatches(live), true);
  for (const hash of ["unverified", "8c3a17cc592402d15b7a67597f70dedaa26f967d763daba2ca3f5022a6d3c980"]) {
    assert.equal(migrationHistoryMatches([...live, { hash, created_at: 1798715536787 }]), false);
  }
  assert.equal(migrationHistoryMatches(live.slice(1)), false);
  assert.equal(migrationHistoryMatches(live.with(7, { ...live[7], hash: "altered" })), false);
});
