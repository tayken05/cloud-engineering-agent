import "server-only";

import { isProxy } from "node:util/types";

import { creativeTechnique, type CreativeObservation } from "../../features/ai-content/creative-techniques.ts";
import { inspectCreativeMaterial } from "./creative-references.ts";

const key = ["ownerId", "sourceId", "revision"] as const;
const binding = [...key, "project", "purpose", "policyRevision", "fingerprint", "rights", "effectiveAt", "expiresAt"];
const channels = ["text", "reply", "caption", "ocr", "metadata", "suggestion"] as const;
const revisionFields = [...binding, ...channels, "revoked", "deleted", "quarantined"];
const reviewFields = [...binding, "decision", "observation"];

type Decision = {
  ownerId: string;
  sourceId: string;
  revision: number;
  project: "cloud-x";
  purpose: "creative-inspiration";
  policyRevision: number;
  fingerprint: string;
  rights: "observation-only";
  effectiveAt: number;
  expiresAt: number;
} & (
  | { decision: "approved"; observation: CreativeObservation }
  | { decision: "rejected" | "withdrawn"; observation: null }
);

function exact(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype)
    return false;
  return Reflect.ownKeys(value).length === names.length && names.every((name) => {
    const field = Object.getOwnPropertyDescriptor(value, name);
    return field?.enumerable && Object.hasOwn(field, "value");
  });
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(value);
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
}

// The server supplies the authenticated identity, active policy, clock and
// authoritative current join. Only the proposed review comes from the caller.
// null means no change: never erase a previous decision on invalid input.
// A future writer must check the head and prior decision atomically with the
// write, retaining terminal decisions even when they no longer select a label.
export function validateCreativeReferenceDecision(
  authenticatedOwnerId: string | null,
  policyRevision: number,
  now: number,
  current: unknown,
  proposed: unknown,
): Decision | null {
  if (!identifier(authenticatedOwnerId) || !positiveInt(policyRevision) || !timestamp(now)) return null;
  if (!exact(current, ["head", "revision", "review"]) || !exact(proposed, reviewFields)) return null;
  const { head, revision: row, review } = current;
  if (!exact(head, key) || !exact(row, revisionFields)) return null;
  const { sourceId, revision, fingerprint, effectiveAt, expiresAt } = row;
  if (
    row.ownerId !== authenticatedOwnerId || !identifier(sourceId) || !positiveInt(revision) ||
    key.some((field) => head[field] !== row[field]) ||
    row.project !== "cloud-x" || row.purpose !== "creative-inspiration" ||
    !positiveInt(row.policyRevision) || row.rights !== "observation-only" ||
    typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint) ||
    !timestamp(effectiveAt) || !timestamp(expiresAt) || expiresAt <= effectiveAt ||
    binding.some((field) => proposed[field] !== row[field])
  ) return null;

  if (review !== null && (!exact(review, reviewFields) || binding.some((field) => review[field] !== row[field])))
    return null;

  const grant = {
    ownerId: authenticatedOwnerId, sourceId, revision, policyRevision: row.policyRevision, fingerprint, effectiveAt, expiresAt,
    project: "cloud-x", purpose: "creative-inspiration", rights: "observation-only",
  } as const;

  // Withdraw the original grant even after a policy change or expiry.
  if (proposed.decision === "withdrawn") {
    if (proposed.observation !== null || review?.decision !== "approved" || !creativeTechnique(review.observation))
      return null;
    return { ...grant, decision: "withdrawn", observation: null };
  }

  if (row.policyRevision !== policyRevision) return null;
  if (review !== null && (review.decision !== "pending" || review.observation !== null)) return null;
  if (proposed.decision === "rejected" && proposed.observation === null)
    return { ...grant, decision: "rejected", observation: null };

  const observation = creativeTechnique(proposed.observation);
  if (
    proposed.decision !== "approved" || !observation ||
    row.revoked !== false || row.deleted !== false || row.quarantined !== false ||
    now < effectiveAt || now >= expiresAt
  ) return null;

  const material: Record<string, string> = {};
  for (const channel of channels) {
    const value = row[channel];
    if (value === null) continue;
    if (typeof value !== "string") return null;
    material[channel] = value;
  }
  const intake = inspectCreativeMaterial(material);
  if (intake.state !== "review_required" || intake.fingerprint !== fingerprint) return null;
  return { ...grant, decision: "approved", observation };
}
