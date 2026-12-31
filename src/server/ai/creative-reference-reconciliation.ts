import "server-only";

import { isProxy } from "node:util/types";
import { and, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { creativeTechnique } from "../../features/ai-content/creative-techniques.ts";
import {
  creativeReferenceHeads as heads,
  creativeReferenceRevisions as revisions,
  creativeReferenceReviews as reviews,
} from "../db/schema.ts";

type Reader = Pick<PgDatabase<PgQueryResultHKT>, "select">;
type Evidence = "match" | "changed" | "unknown";
type Row = Record<string, unknown>;

function binding(table: typeof revisions | typeof reviews) {
  return {
    ownerId: table.ownerId, sourceId: table.sourceId, revision: table.revision,
    project: table.project, purpose: table.purpose, policyRevision: table.policyRevision,
    fingerprint: table.fingerprint, rights: table.rights,
    effectiveAt: table.effectiveAt, expiresAt: table.expiresAt,
  };
}

const projection = {
  head: { ownerId: heads.ownerId, sourceId: heads.sourceId, revision: heads.revision },
  revision: binding(revisions),
  review: { ...binding(reviews), decision: reviews.decision, observation: reviews.observation },
};
const fields = Object.keys(projection.revision);

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(value);
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function validBinding(row: Row) {
  return identifier(row.ownerId) && identifier(row.sourceId) && positiveInt(row.revision) &&
    row.project === "cloud-x" && row.purpose === "creative-inspiration" && positiveInt(row.policyRevision) &&
    row.rights === "observation-only" && typeof row.fingerprint === "string" && /^[0-9a-f]{64}$/.test(row.fingerprint) &&
    typeof row.effectiveAt === "number" && Number.isSafeInteger(row.effectiveAt) && row.effectiveAt > 0 &&
    typeof row.expiresAt === "number" && Number.isSafeInteger(row.expiresAt) &&
    row.effectiveAt < row.expiresAt && row.expiresAt <= 8640000000000000;
}

function validDecision(row: Row) {
  return row.decision === "approved" ? creativeTechnique(row.observation) !== undefined :
    (row.decision === "rejected" || row.decision === "withdrawn") && row.observation === null;
}

// Copy own data fields before any await. Only validated primitives survive.
function capture(value: unknown) {
  if (!value || typeof value !== "object" || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype)
    return null;
  const names = Object.keys(projection.review);
  if (Reflect.ownKeys(value).length !== names.length) return null;
  const copy: Row = {};
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field?.enumerable || !Object.hasOwn(field, "value")) return null;
    copy[name] = field.value;
  }
  return validBinding(copy) && validDecision(copy) ? copy : null;
}

// Supply a fresh statement outside the uncertain transaction. This reports
// current state only: neither request attribution nor eligibility for use.
// Missing evidence is never permission to replay a write.
export async function reconcileCreativeReferenceDecision(
  reader: Reader,
  authenticatedOwnerId: string | null,
  attempted: unknown,
): Promise<Evidence> {
  const attempt = capture(attempted);
  if (!identifier(authenticatedOwnerId) || !attempt || attempt.ownerId !== authenticatedOwnerId ||
      !identifier(attempt.sourceId)) return "unknown";
  const sourceId = attempt.sourceId;
  const join = (table: typeof revisions | typeof reviews) => and(
    eq(heads.ownerId, table.ownerId), eq(heads.sourceId, table.sourceId), eq(heads.revision, table.revision),
  );

  try {
    const rows = await reader.select(projection).from(heads)
      .leftJoin(revisions, join(revisions))
      .leftJoin(reviews, join(reviews))
      .where(and(eq(heads.ownerId, authenticatedOwnerId), eq(heads.sourceId, sourceId)))
      .limit(2);
    if (rows.length !== 1) return "unknown";
    const { head, revision, review } = rows[0];
    if (!revision || !validBinding(revision) || head.ownerId !== authenticatedOwnerId ||
        head.sourceId !== sourceId || revision.ownerId !== head.ownerId ||
        revision.sourceId !== head.sourceId || revision.revision !== head.revision) return "unknown";

    // A new verified head supersedes the attempt even before its first review.
    // Contradictory bindings for a single immutable revision are inconclusive.
    const stored: Row = revision;
    const decision: Row | null = review;
    if (decision && fields.some((name) => decision[name] !== stored[name])) return "unknown";
    if (head.revision !== attempt.revision) return "changed";
    if (!decision || !validDecision(decision) || fields.some((name) => stored[name] !== attempt[name]))
      return "unknown";
    return decision.decision === attempt.decision && decision.observation === attempt.observation
      ? "match" : "changed";
  } catch {
    return "unknown";
  }
}
