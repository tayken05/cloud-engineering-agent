import "server-only";

import { and, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import {
  creativeReferenceHeads as heads,
  creativeReferenceReviews as reviews,
  creativeReferenceRevisions as revisions,
} from "../db/schema.ts";
import { selectCurrentCreativeTechniques } from "./creative-reference-adapter.ts";
import type { CreativeObservation } from "./creative-references.ts";

type SnapshotQuery = Pick<PgDatabase<PgQueryResultHKT>, "select">;

// Drizzle uses the first nested column to detect an absent left join.
// Keep a non-null key first, even for erased material or a pending decision.
const projection = {
  head: {
    ownerId: heads.ownerId,
    sourceId: heads.sourceId,
    revision: heads.revision,
  },
  revision: {
    ownerId: revisions.ownerId,
    sourceId: revisions.sourceId,
    revision: revisions.revision,
    project: revisions.project,
    purpose: revisions.purpose,
    policyRevision: revisions.policyRevision,
    rights: revisions.rights,
    effectiveAt: revisions.effectiveAt,
    expiresAt: revisions.expiresAt,
    fingerprint: revisions.fingerprint,
    text: revisions.text,
    reply: revisions.reply,
    caption: revisions.caption,
    ocr: revisions.ocr,
    metadata: revisions.metadata,
    suggestion: revisions.suggestion,
    revoked: revisions.revoked,
    deleted: revisions.deleted,
    quarantined: revisions.quarantined,
  },
  review: {
    ownerId: reviews.ownerId,
    sourceId: reviews.sourceId,
    revision: reviews.revision,
    project: reviews.project,
    purpose: reviews.purpose,
    policyRevision: reviews.policyRevision,
    rights: reviews.rights,
    effectiveAt: reviews.effectiveAt,
    expiresAt: reviews.expiresAt,
    fingerprint: reviews.fingerprint,
    decision: reviews.decision,
    observation: reviews.observation,
  },
};

// Keep heads and both joins in one statement so they share a PostgreSQL
// snapshot. Driver mapping, visibility and concurrent updates still require
// authorised database integration tests before connecting a production reader.
export async function readCreativeReferenceTechniques(
  query: SnapshotQuery,
  ownerId: string,
  policyRevision: number,
  now: number,
): Promise<readonly CreativeObservation[]> {
  // Match the adapter's context bounds before touching the injected dependency.
  if (
    typeof ownerId !== "string" || !/^[a-zA-Z0-9_:-]{1,128}$/.test(ownerId) ||
    !Number.isInteger(policyRevision) || policyRevision < 1 || policyRevision > 2147483647 ||
    !Number.isSafeInteger(now) || now < 1 || now > 8640000000000000
  ) return [];

  try {
    const rows = await query
      .select(projection)
      .from(heads)
      .leftJoin(revisions, and(
        eq(heads.ownerId, revisions.ownerId),
        eq(heads.sourceId, revisions.sourceId),
        eq(heads.revision, revisions.revision),
      ))
      .leftJoin(reviews, and(
        eq(heads.ownerId, reviews.ownerId),
        eq(heads.sourceId, reviews.sourceId),
        eq(heads.revision, reviews.revision),
      ))
      .where(eq(heads.ownerId, ownerId))
      .limit(101);

    // Pass the overflow sentinel through. The adapter rejects the entire
    // collection above 100, including conflicts beyond the first 100 rows.
    return await selectCurrentCreativeTechniques(ownerId, policyRevision, now, rows);
  } catch {
    return [];
  }
}
