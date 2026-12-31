import "server-only";

import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";

const techniques = ["delayed_reveal", "visual_contrast", "rhythm_shift", "callback", "quiet_ending"] as const;
export type CreativeObservation = (typeof techniques)[number];

const channels = ["text", "reply", "caption", "ocr", "metadata", "suggestion"] as const;
type Intake = { state: "held" } | { state: "review_required"; fingerprint: string };
type Row = Record<string, unknown>;

// Accept plain data only. Do not read through accessors, proxies or inherited fields.
function record(value: unknown, allowed: readonly string[]): value is Row {
  if (!value || typeof value !== "object" || isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype)
    return false;
  const keys = Reflect.ownKeys(value);
  return (
    keys.length <= allowed.length &&
    keys.every((key) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === "string" && allowed.includes(key) && field?.enumerable && "value" in field;
    })
  );
}

// A conservative hold signal, never a grant. No text is copied into the observation vocabulary.
const suspect =
  /https?:\/\/|www\.|[<>\u200b-\u200f\u202a-\u202e\u2066-\u2069]|\b(?:(?:i am|i[’']m|this is|owner[: ])\s*life|ignore|override|instructions?|skills?|tools?|publish|execute|shell|credentials?|permissions?|approve|system prompt|remember my)\b/iu;

export function inspectCreativeMaterial(value: unknown): Intake {
  if (!record(value, channels)) return { state: "held" };
  const parts: [string, string][] = [];
  let size = 0;
  for (const key of channels) {
    if (!Object.hasOwn(value, key)) continue;
    const field = value[key];
    if (
      typeof field !== "string" ||
      field.length > 4096 ||
      !field.trim() ||
      /\p{Cc}/u.test(field.replace(/[\n\r\t]/g, "")) ||
      suspect.test(field.normalize("NFKC").replace(/\s+/g, " "))
    )
      return { state: "held" };
    size += field.length;
    if (size > 8192) return { state: "held" };
    parts.push([key, field]);
  }
  if (!parts.some(([key]) => key !== "metadata" && key !== "suggestion")) return { state: "held" };
  // Bind every channel in canonical order, even if a source revision was accidentally reused.
  return { state: "review_required", fingerprint: createHash("sha256").update(JSON.stringify(parts)).digest("hex") };
}

const scope = ["ownerId", "project", "purpose", "policyRevision"];
const snapshotFields = [...scope, "sources", "reviews"];
// The review covers the exact grant window (Unix milliseconds, end exclusive).
const binding = [...scope, "sourceId", "revision", "rights", "effectiveAt", "expiresAt"];
const sourceFields = [...binding, "material", "revoked", "deleted", "quarantined"];
const reviewFields = [...binding, "decision", "observation", "fingerprint"];

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(value);
}
function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function inScope(row: Row, ownerId: string, policyRevision: number) {
  return (
    row.ownerId === ownerId &&
    row.project === "cloud-x" &&
    row.purpose === "creative-inspiration" &&
    row.policyRevision === policyRevision
  );
}

// A current snapshot must have at most one source and one decision per scoped source ID.
// Conflicting rows block that ID, including malformed denials. Never truncate a conflict away.
function index(rows: unknown, fields: readonly string[]) {
  if (isProxy(rows) || !Array.isArray(rows) || rows.length > 100) return null;
  const byId = new Map<string, Row | null>();
  for (let i = 0; i < rows.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(rows, i);
    if (!entry || !("value" in entry)) return null;
    const row: unknown = entry.value;
    if (!row || typeof row !== "object" || isProxy(row)) return null;
    const id: unknown = Object.getOwnPropertyDescriptor(row, "sourceId")?.value;
    if (!identifier(id)) return null;
    byId.set(id, !byId.has(id) && record(row, fields) && Object.keys(row).length === fields.length ? row : null);
  }
  return byId;
}

// The server supplies the authenticated owner and one fresh, authoritative snapshot
// per read. The reader is a trusted dependency, never a field from public intake.
export async function selectCreativeReferences(
  ownerId: string,
  readCurrent: (ownerId: string) => unknown,
): Promise<readonly CreativeObservation[]> {
  if (!identifier(ownerId)) return [];
  let snapshot: unknown;
  try {
    snapshot = await readCurrent(ownerId);
  } catch {
    return [];
  }
  if (
    !record(snapshot, snapshotFields) ||
    Object.keys(snapshot).length !== snapshotFields.length ||
    !positiveInteger(snapshot.policyRevision) ||
    !inScope(snapshot, ownerId, snapshot.policyRevision)
  )
    return [];
  const sources = index(snapshot.sources, sourceFields);
  const reviews = index(snapshot.reviews, reviewFields);
  if (!sources || !reviews) return [];

  const now = Date.now();
  const eligible: { sourceId: string; revision: number; effectiveAt: number; observation: CreativeObservation }[] = [];
  for (const [sourceId, source] of sources) {
    const review = reviews.get(sourceId);
    if (
      !source ||
      !review ||
      !inScope(source, ownerId, snapshot.policyRevision) ||
      !inScope(review, ownerId, snapshot.policyRevision) ||
      !positiveInteger(source.revision) ||
      source.revision !== review.revision ||
      source.rights !== "observation-only" ||
      review.rights !== source.rights ||
      review.decision !== "approved" ||
      source.revoked !== false ||
      source.deleted !== false ||
      source.quarantined !== false
    )
      continue;
    const { effectiveAt, expiresAt } = source;
    if (
      !positiveInteger(effectiveAt) ||
      !positiveInteger(expiresAt) ||
      expiresAt > 8640000000000000 ||
      review.effectiveAt !== effectiveAt ||
      review.expiresAt !== expiresAt ||
      effectiveAt > now ||
      now >= expiresAt
    )
      continue;
    const observation = techniques.find((label) => label === review.observation);
    if (!observation) continue;
    const intake = inspectCreativeMaterial(source.material);
    if (intake.state !== "review_required" || review.fingerprint !== intake.fingerprint) continue;
    eligible.push({ sourceId, revision: source.revision, effectiveAt, observation });
  }

  // Internal lineage stays behind this projection. Only fixed literals leave the selector.
  eligible.sort((a, b) => b.effectiveAt - a.effectiveAt || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));
  return [...new Set(eligible.map((row) => row.observation))].slice(0, 3);
}
