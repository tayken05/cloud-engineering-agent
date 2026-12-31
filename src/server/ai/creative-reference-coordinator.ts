import "server-only";

import { isProxy } from "node:util/types";

import { reconcileCreativeReferenceDecision } from "./creative-reference-reconciliation.ts";
import { saveCreativeReferenceDecision } from "./creative-reference-writer.ts";

type SaveInputs = Parameters<typeof saveCreativeReferenceDecision>;
type Reader = Parameters<typeof reconcileCreativeReferenceDecision>[0];

// Preserve descriptors so the writer can reject getters, hidden keys and
// non-scalar fields without invoking them or normalising an invalid request.
function snapshot(request: unknown): unknown {
  if (!request || typeof request !== "object" || isProxy(request) ||
      Object.getPrototypeOf(request) !== Object.prototype) return null;
  return Object.defineProperties({}, Object.getOwnPropertyDescriptors(request));
}

// Supply a single-attempt transaction and a fresh reader independent of it.
// Even an exact match describes current state only. The save stays unconfirmed.
export async function coordinateCreativeReferenceDecision(
  transaction: SaveInputs[0],
  freshReader: () => Reader,
  authority: SaveInputs[1],
  request: unknown,
) {
  const { authenticatedOwnerId, policyRevision, now } = authority;
  const attempt = snapshot(request);
  const status = await saveCreativeReferenceDecision(
    transaction, { authenticatedOwnerId, policyRevision: policyRevision.bind(authority), now: now.bind(authority) }, attempt,
  );
  if (status !== "unconfirmed") return { status } as const;

  try {
    const evidence = await reconcileCreativeReferenceDecision(freshReader(), authenticatedOwnerId, attempt);
    return { status, evidence } as const;
  } catch {
    // Reader acquisition can fail before reconciliation starts.
    return { status, evidence: "unknown" } as const;
  }
}
