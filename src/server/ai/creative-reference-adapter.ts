import "server-only";

import { isProxy } from "node:util/types";

import { inspectCreativeMaterial, selectCreativeReferences, type CreativeObservation } from "./creative-references.ts";

const key = ["ownerId", "sourceId", "revision"] as const;
const binding = [...key, "project", "purpose", "policyRevision", "rights", "effectiveAt", "expiresAt", "fingerprint"] as const;
const channels = ["text", "reply", "caption", "ocr", "metadata", "suggestion"] as const;
const flags = ["revoked", "deleted", "quarantined"] as const;
const revisionFields = [...binding, ...channels, ...flags];
const reviewFields = [...binding, "decision", "observation"];

type Row = Record<string, unknown>;

function exactRecord(value: unknown, fields: readonly string[]): value is Row {
  if (!value || typeof value !== "object" || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype)
    return false;
  return Reflect.ownKeys(value).length === fields.length && fields.every((name) => {
    const field = Object.getOwnPropertyDescriptor(value, name);
    return field?.enumerable && Object.hasOwn(field, "value");
  });
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(value);
}

function revisionNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
}

// A future reader must take one consistent owner-scoped snapshot, starting at
// heads and left joining the exact revision and its optional decision. Include
// tombstones, missing joins (null) and conflicts. Never prefilter by approval,
// paginate away duplicates, or reuse an earlier snapshot on a later request.
export async function selectCurrentCreativeTechniques(
  ownerId: string,
  policyRevision: number,
  now: number,
  rows: unknown,
): Promise<readonly CreativeObservation[]> {
  if (!identifier(ownerId) || !revisionNumber(policyRevision) || !timestamp(now)) return [];
  if (
    isProxy(rows) || !Array.isArray(rows) || Object.getPrototypeOf(rows) !== Array.prototype ||
    rows.length > 100 || Reflect.ownKeys(rows).length !== rows.length + 1
  ) return [];

  const seen = new Set<string>();
  const sources: Row[] = [];
  const reviews: Row[] = [];
  const scope = { ownerId, policyRevision, project: "cloud-x", purpose: "creative-inspiration" };

  for (let i = 0; i < rows.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(rows, i);
    if (!slot?.enumerable || !Object.hasOwn(slot, "value")) return [];
    const row: unknown = slot.value;
    if (!exactRecord(row, ["head", "revision", "review"])) return [];
    const { head, revision, review } = row;
    if (!exactRecord(head, key) || head.ownerId !== ownerId || !identifier(head.sourceId) ||
        !revisionNumber(head.revision) || seen.has(head.sourceId)) return [];
    seen.add(head.sourceId);

    if (revision === null && review === null) continue;
    if (!exactRecord(revision, revisionFields) || (review !== null && !exactRecord(review, reviewFields))) return [];
    const { sourceId, rights, effectiveAt, expiresAt, revoked, deleted, quarantined } = revision;
    if (
      key.some((field) => revision[field] !== head[field]) ||
      revision.project !== scope.project || revision.purpose !== scope.purpose ||
      revision.policyRevision !== policyRevision || rights !== "observation-only" ||
      !timestamp(effectiveAt) || !timestamp(expiresAt) || effectiveAt >= expiresAt ||
      flags.some((field) => typeof revision[field] !== "boolean")
    ) return [];

    const material: Record<string, string> = {};
    for (const channel of channels) {
      const value = revision[channel];
      if (value === null) continue;
      if (typeof value !== "string") return [];
      material[channel] = value;
    }

    // Both the supplied snapshot time and the selector's fresh clock must
    // satisfy the original grant. Never shift or extend a reviewed window.
    if (!review || now < effectiveAt || now >= expiresAt || revoked || deleted || quarantined) continue;
    if (binding.some((field) => review[field] !== revision[field])) continue;
    if (typeof review.decision !== "string" || typeof review.observation !== "string") continue;
    const intake = inspectCreativeMaterial(material);
    if (intake.state !== "review_required" || revision.fingerprint !== intake.fingerprint) continue;

    // Copy only verified scalar fields before the selector's first await.
    const grant = { ...scope, sourceId, revision: head.revision, rights, effectiveAt, expiresAt };
    sources.push({ ...grant, material, revoked, deleted, quarantined });
    reviews.push({ ...grant, fingerprint: intake.fingerprint, decision: review.decision, observation: review.observation });
  }

  return selectCreativeReferences(ownerId, () => ({ ...scope, sources, reviews }));
}
