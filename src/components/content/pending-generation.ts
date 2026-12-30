import type { AiDraftRequest, AiPreparePostRequest } from "@/features/ai-content/types";

type Request = AiPreparePostRequest | AiDraftRequest;
const key = "cloud-engineering-agent:pending-text:v1";

export function subscribePending(notify: () => void) {
  window.addEventListener(key, notify);
  return () => window.removeEventListener(key, notify);
}

export function pendingRequest() {
  try { return window.sessionStorage.getItem(key); }
  catch { return null; }
}

export function dismissPending() {
  window.sessionStorage.removeItem(key);
  window.dispatchEvent(new Event(key));
}

// Remember only the original request in this tab, never a provider result.
// A lost response must leave a recovery path even across a page reload.
export async function sendGeneration<T extends { ok: boolean }>(request: Request, action: (request: Request) => Promise<T>) {
  if (pendingRequest()) throw new Error("Resolve the previous request first.");
  const serialized = JSON.stringify(request);
  window.sessionStorage.setItem(key, serialized);
  window.dispatchEvent(new Event(key));
  const result = await action(request);
  if (result.ok && pendingRequest() === serialized) dismissPending();
  return result;
}

export async function recoverGeneration<T extends { ok: boolean }>(
  prepare: (request: unknown, recoverOnly: true) => Promise<T>,
  draft: (request: unknown, recoverOnly: true) => Promise<T>,
) {
  const serialized = pendingRequest();
  if (!serialized) throw new Error("No pending request.");
  const request: unknown = JSON.parse(serialized);
  if (!request || typeof request !== "object") throw new Error("Invalid pending request.");
  const action = "draftId" in request ? draft : prepare;
  const result = await action(request, true);
  if (result.ok && pendingRequest() === serialized) dismissPending();
  return result;
}
