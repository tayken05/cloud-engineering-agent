import "server-only";

import { isDeepStrictEqual } from "node:util";
import { isProxy } from "node:util/types";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import {
  creativeReferenceHeads as heads,
  creativeReferenceRevisions as revisions,
  creativeReferenceReviews as reviews,
} from "../db/schema.ts";
import { validateCreativeReferenceDecision } from "./creative-reference-decision.ts";

type Tx = Pick<PgDatabase<PgQueryResultHKT>, "select" | "insert" | "update">;
type Transaction = <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;
type Authority = {
  authenticatedOwnerId: string | null;
  policyRevision: () => number;
  now: () => number;
};

function binding(table: typeof revisions | typeof reviews) {
  return {
    ownerId: table.ownerId, sourceId: table.sourceId, revision: table.revision,
    project: table.project, purpose: table.purpose, policyRevision: table.policyRevision,
    fingerprint: table.fingerprint, rights: table.rights,
    effectiveAt: table.effectiveAt, expiresAt: table.expiresAt,
  };
}

const revisionFields = {
  ...binding(revisions),
  text: revisions.text, reply: revisions.reply, caption: revisions.caption,
  ocr: revisions.ocr, metadata: revisions.metadata, suggestion: revisions.suggestion,
  quarantined: revisions.quarantined, revoked: revisions.revoked, deleted: revisions.deleted,
};
const reviewFields = { ...binding(reviews), decision: reviews.decision, observation: reviews.observation };

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(value);
}

// Capture only own scalar data before the first await. Never dereference a
// request getter or let a caller change the proposed decision during a wait.
function proposal(value: unknown) {
  if (!value || typeof value !== "object" || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype)
    return null;
  const fields = Object.keys(reviewFields);
  if (Reflect.ownKeys(value).length !== fields.length) return null;
  const copy: Record<string, unknown> = {};
  for (const name of fields) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    const item: unknown = field.value;
    if (item !== null && typeof item !== "number" && typeof item !== "string") return null;
    copy[name] = item;
  }
  return copy;
}

// Inject a single-attempt transaction that rolls back callback errors and
// resolves only after commit. Editors must also lock the head before edits.
// An unconfirmed result requires reconciliation, never an automatic replay.
export async function saveCreativeReferenceDecision(
  transaction: Transaction,
  authority: Authority,
  request: unknown,
): Promise<"saved" | "unchanged" | "unconfirmed"> {
  const { authenticatedOwnerId: ownerId } = authority;
  const proposed = proposal(request);
  if (!identifier(ownerId) || !proposed || proposed.ownerId !== ownerId || !identifier(proposed.sourceId))
    return "unchanged";
  const sourceId = proposed.sourceId;

  try {
    return await transaction<"saved" | "unchanged">(async (tx) => {
      // Lock the stable parent first, even when there is no decision row.
      // Separate statements give a waiting READ COMMITTED writer a fresh
      // view of the winner's review after the head lock is acquired.
      const current = await tx.select().from(heads)
        .where(and(eq(heads.ownerId, ownerId), eq(heads.sourceId, sourceId))).for("update");
      if (current.length !== 1 || current[0].revision !== proposed.revision) return "unchanged";
      const head = current[0];
      const exact = (table: typeof revisions | typeof reviews) => and(
        eq(table.ownerId, ownerId), eq(table.sourceId, sourceId), eq(table.revision, head.revision),
      );
      const records = await tx.select(revisionFields).from(revisions).where(exact(revisions)).for("update");
      if (records.length !== 1) return "unchanged";
      const prior = await tx.select(reviewFields).from(reviews).where(exact(reviews)).for("update");
      if (prior.length > 1) return "unchanged";
      const review = prior[0] ?? null;
      const snapshot = { head, revision: records[0], review };
      const validate = () => validateCreativeReferenceDecision(
        ownerId, authority.policyRevision(), authority.now(), snapshot, proposed,
      );
      const decision = validate();
      if (!decision) return "unchanged";

      const written = review
        ? await tx.update(reviews).set({
            decision: decision.decision, observation: decision.observation, updatedAt: sql`clock_timestamp()`,
          }).where(and(exact(reviews), eq(reviews.decision, review.decision))).returning(reviewFields)
        : await tx.insert(reviews).values(decision).returning(reviewFields);

      if (written.length !== 1 || !isDeepStrictEqual(written[0], decision) || !validate())
        throw new Error("Decision could not be verified");
      return "saved";
    });
  } catch {
    return "unconfirmed";
  }
}
