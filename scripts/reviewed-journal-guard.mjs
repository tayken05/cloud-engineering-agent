import { createHash } from "node:crypto";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { approvedMigrationHistory } from "./migration-history-guard.mjs";

const historicalJournal = {
  version: "7",
  dialect: "postgresql",
  entries: approvedMigrationHistory.map(({ tag, timestamp }, idx) => ({
    idx,
    version: "7",
    when: timestamp,
    tag,
    breakpoints: true,
  })),
};

// Reviewed in df4264a. This additional artifact belongs only to the repository.
// It must never extend the list used to validate rows from a live database.
const repositoryJournal = {
  ...historicalJournal,
  entries: [
    ...historicalJournal.entries,
    { idx: 8, version: "7", when: 1798715536787, tag: "0008_creative_reference_storage", breakpoints: true },
  ],
};
const preparedSql = new URL("../drizzle/0008_creative_reference_storage.sql", import.meta.url);
const preparedSha256 = "8c3a17cc592402d15b7a67597f70dedaa26f967d763daba2ca3f5022a6d3c980";

export function reviewedJournalMatches(journal) {
  if (historicalJournal.entries.length !== 8) return false;
  if (isDeepStrictEqual(journal, historicalJournal)) return true;
  if (!isDeepStrictEqual(journal, repositoryJournal)) return false;

  // Keep the existing synchronous guard API. Read fresh bytes from a fixed
  // repository path, never a path or digest supplied by the journal.
  try {
    const bytes = fs.readFileSync(preparedSql);
    return createHash("sha256").update(bytes).digest("hex") === preparedSha256;
  } catch {
    return false;
  }
}
