import type { ContentDraft, ContentIdea } from "../content-studio/content-types.ts";
import { optionalTechniques, type CreativeObservation } from "./creative-techniques.ts";
import { draftInput, draftInstructions, ideaInput, ideaInstructions, preparePostInput, preparePostInstructions } from "./prompts.ts";
import {
  draftOutputSchema,
  ideaOutputSchema,
  isNearDuplicate,
  isPremiseNearDuplicate,
  preparedPostOutputSchema,
  requestFingerprint,
  validateDraftOutput,
  validateIdeaRequest,
  validateIdeaSuggestions,
  validatePreparedPostOutput,
  validatePreparePostRequest,
} from "./validation.ts";
import {
  AiGenerationError,
  type AiCreativeMemory,
  type AiDraftOutput,
  type AiDraftRequest,
  type AiPreparePostRequest,
  type AiIdeaSuggestion,
  type AiPreparedPostOutput,
  type AiProviderRequest,
  type AiResearchEvidence,
  type AiRunStore,
  type AiRuntimeConfig,
  type AiTextProvider,
} from "./types.ts";

const IDEA_MAX_OUTPUT_TOKENS = 3_200;
const DRAFT_MAX_OUTPUT_TOKENS = 4_800;
const PREPARED_POST_MAX_OUTPUT_TOKENS = 6_000;

function ensureEnabled(config: AiRuntimeConfig) {
  if (!config.enabled) throw new AiGenerationError("disabled", "AI generation is disabled by configuration.");
  if (config.monthlyBudgetMicrousd <= 0) throw new AiGenerationError("budget_exhausted", "The AI monthly allowance is zero.");
}

function reserveText(config: AiRuntimeConfig, instructions: string, input: string, schema: object, maxOutput: number) {
  // Count serialized UTF-8 bytes including the schema, plus an allowance for request framing.
  const bytes = new TextEncoder().encode(JSON.stringify({ instructions, input, schema })).byteLength;
  const reservation = estimateCostMicrousd(config, bytes + 4096, maxOutput);
  if (!Number.isSafeInteger(reservation) || reservation <= 0) {
    throw new AiGenerationError("invalid_configuration", "A positive text reservation is required.");
  }
  return reservation;
}

export function estimateCostMicrousd(config: AiRuntimeConfig, inputTokens: number, outputTokens: number): number {
  return Math.ceil(inputTokens * config.inputCostPerMillionUsd + outputTokens * config.outputCostPerMillionUsd);
}

async function requestText(
  input: { config: AiRuntimeConfig; ownerId: string; provider: AiTextProvider; store: AiRunStore },
  runId: string,
  request: AiProviderRequest,
) {
  const { inputTokens, outputTokens, responseId, readData } = await input.provider.generateStructured(request);
  const estimatedCostMicrousd = inputTokens === null || outputTokens === null
    ? null : estimateCostMicrousd(input.config, inputTokens, outputTokens);
  await input.store.recordReceipt({ ownerId: input.ownerId, runId, inputTokens, outputTokens, responseId, estimatedCostMicrousd });
  return readData();
}

function payload(value: object): Readonly<Record<string, unknown>> {
  return JSON.parse(JSON.stringify(value)) as Readonly<Record<string, unknown>>;
}

export async function generateIdeaBatch(input: Readonly<{
  config: AiRuntimeConfig;
  evidence: readonly AiResearchEvidence[];
  existingSubjects: readonly string[];
  ownerId: string;
  provider: AiTextProvider;
  request: unknown;
  store: AiRunStore;
}>): Promise<Readonly<{ duplicate: boolean; runId: string; suggestions: readonly AiIdeaSuggestion[] }>> {
  ensureEnabled(input.config);
  const request = validateIdeaRequest(input.request);
  const evidence = request.researchPath === "news" ? input.evidence.slice(0, 20) : input.evidence.slice(0, 8);
  const allowedEvidence = new Set(evidence.map((item) => item.id));
  const instructions = ideaInstructions();
  const providerInput = ideaInput(request, evidence, input.existingSubjects);
  const schema = ideaOutputSchema();
  const reservationMicrousd = reserveText(input.config, instructions, providerInput, schema, IDEA_MAX_OUTPUT_TOKENS);
  const fingerprint = requestFingerprint({ request, evidenceIds: [...allowedEvidence].sort() });
  const reservation = await input.store.begin({
    evidenceIds: [...allowedEvidence], fingerprint, idempotencyKey: request.idempotencyKey,
    kind: "idea_batch", model: input.provider.model, monthlyBudgetMicrousd: input.config.monthlyBudgetMicrousd,
    ownerId: input.ownerId, provider: input.provider.id, requestedCount: request.batchSize, reservationMicrousd,
  });
  if (reservation.duplicate) return { duplicate: true, runId: reservation.runId, suggestions: [] };
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.timeout(input.config.requestTimeoutMs);
    const data = await requestText(input, reservation.runId, { input: providerInput, instructions, maxOutputTokens: IDEA_MAX_OUTPUT_TOKENS, schema, schemaName: "cloud_content_idea_batch", signal });
    const suggestions = validateIdeaSuggestions(data, allowedEvidence, request.batchSize);
    const prior = [...input.existingSubjects];
    for (const suggestion of suggestions) {
      if (isNearDuplicate(`${suggestion.title} ${suggestion.technicalSubject}`, prior)) throw new AiGenerationError("invalid_output", "The generated batch repeated existing or proposed content.");
      prior.push(`${suggestion.title} ${suggestion.technicalSubject}`);
    }
    await input.store.complete({
      text: true,
      ownerId: input.ownerId,
      runId: reservation.runId,
      suggestions: suggestions.map((suggestion) => ({ kind: "idea_batch" as const, payload: payload(suggestion), verificationStatus: suggestion.verificationStatus })),
    });
    return { duplicate: false, runId: reservation.runId, suggestions };
  } catch (error) {
    const safe = error instanceof AiGenerationError ? error : new AiGenerationError("provider_failure", "AI idea generation failed.");
    await input.store.fail({ noDispatch: !signal, errorCode: safe.code, ownerId: input.ownerId, runId: reservation.runId });
    throw safe;
  }
}

// Bind a validated result to the original request without retaining prompts or
// recomputing the run fingerprint from a later workspace or creative memory.
export function generationBinding(
  ownerId: string, runId: string, fingerprint: string, request: AiPreparePostRequest | AiDraftRequest,
  evidence: ReadonlySet<string>, target: { createdAt: string; formatId?: string } | null, output: object,
) {
  // JSONB does not preserve object key order.
  const canonical = JSON.stringify(output, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  return requestFingerprint({
    operation: "draftId" in request ? "draft" : "prepare", ownerId, runId, fingerprint,
    request, evidence: [...evidence].sort(), target, canonical,
  });
}

export async function preparePost(input: Readonly<{
  config: AiRuntimeConfig;
  evidence: readonly AiResearchEvidence[];
  creativeMemory: readonly AiCreativeMemory[];
  techniques?: readonly CreativeObservation[];
  ownerId: string;
  provider: AiTextProvider;
  request: unknown;
  store: AiRunStore;
}>): Promise<Readonly<{ duplicate: boolean; output: AiPreparedPostOutput | null; runId: string }>> {
  ensureEnabled(input.config);
  const request = validatePreparePostRequest(input.request);
  const evidence = input.evidence.slice(0, 20);
  const allowedEvidence = new Set(evidence.map((item) => item.id));
  const labels = optionalTechniques(input.techniques);
  const instructions = preparePostInstructions(labels.length > 0);
  const providerInput = preparePostInput(request.direction, evidence, input.creativeMemory, labels);
  const schema = preparedPostOutputSchema();
  const reservationMicrousd = reserveText(input.config, instructions, providerInput, schema, PREPARED_POST_MAX_OUTPUT_TOKENS);
  const fingerprint = requestFingerprint({
    direction: request.direction,
    evidenceIds: [...allowedEvidence].sort(),
    memory: input.creativeMemory.slice(0, 30),
    ...(labels.length ? { optionalCreativeTechniques: labels } : {}),
  });
  const reservation = await input.store.begin({
    evidenceIds: [...allowedEvidence], fingerprint, idempotencyKey: request.idempotencyKey,
    kind: "draft", model: input.provider.model, monthlyBudgetMicrousd: input.config.monthlyBudgetMicrousd,
    ownerId: input.ownerId, provider: input.provider.id, requestedCount: 1, reservationMicrousd,
  });
  if (reservation.duplicate) return { duplicate: true, output: null, runId: reservation.runId };
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.timeout(input.config.requestTimeoutMs);
    const data = await requestText(input, reservation.runId, {
      input: providerInput,
      instructions,
      maxOutputTokens: PREPARED_POST_MAX_OUTPUT_TOKENS,
      schema,
      schemaName: "cloud_prepared_post",
      signal,
    });
    const output = validatePreparedPostOutput(data, allowedEvidence);
    const evidenceById = new Map(evidence.map((item) => [item.id, item]));
    for (const candidate of output.candidates) {
      const candidateEvidence = candidate.evidenceSourceItemIds.flatMap((id) => {
        const item = evidenceById.get(id);
        return item ? [item] : [];
      });
      if (candidate.evidenceBasis === "official_publisher_announcement"
        && candidateEvidence.some((item) => item.publisherKind === "community")) {
        throw new AiGenerationError("invalid_output", "A community record cannot be treated as an official publisher announcement.");
      }
      if (candidate.evidenceBasis === "independently_supported_fact") {
        const publishers = new Set(candidateEvidence.map((item) => item.publisher));
        const independentlySupported = candidateEvidence.some((item) => item.verificationStatus === "verified") || publishers.size >= 2;
        if (!independentlySupported) throw new AiGenerationError("invalid_output", "Independent support requires verified evidence or multiple publishers.");
      }
    }
    const previousPremises = input.creativeMemory.map((item) => `${item.subject} ${item.premise}`);
    const previousApproaches = input.creativeMemory.map((item) => `${item.approach} ${item.formatId} ${item.mediaPath}`);
    for (const candidate of output.candidates) {
      if (isPremiseNearDuplicate(candidate.centralPremise, previousPremises)
        || (candidate.creativeApproach.length > 30 && isNearDuplicate(`${candidate.creativeApproach} ${candidate.formatId} ${candidate.mediaPath}`, previousApproaches))) {
        throw new AiGenerationError("invalid_output", "A creative candidate repeated a recent premise or mechanism.");
      }
    }
    if (output.worthPublishing && output.idea && output.draft
      && (isPremiseNearDuplicate(`${output.idea.title} ${output.idea.contentAngle}`, previousPremises)
        || isNearDuplicate(`${output.draft.title} ${output.draft.caption} ${output.draft.threadPosts.join(" ")}`, input.creativeMemory.map((item) => `${item.subject} ${item.hook}`)))) {
      throw new AiGenerationError("invalid_output", "The prepared post repeated existing content.");
    }
    await input.store.complete({
      text: true,
      ownerId: input.ownerId,
      runId: reservation.runId,
      suggestions: [{ kind: "draft", payload: payload({
        ...output, recoveryBinding: generationBinding(input.ownerId, reservation.runId, fingerprint, request, allowedEvidence, null, output),
      }), verificationStatus: output.draft?.verificationStatus ?? "needs_review" }],
    });
    return { duplicate: false, output, runId: reservation.runId };
  } catch (error) {
    const safe = error instanceof AiGenerationError ? error : new AiGenerationError("provider_failure", "Prepare a Post failed.");
    await input.store.fail({ noDispatch: !signal, errorCode: safe.code, ownerId: input.ownerId, runId: reservation.runId });
    throw safe;
  }
}

export async function generateDraft(input: Readonly<{
  angle: string;
  config: AiRuntimeConfig;
  draft: ContentDraft;
  evidence: readonly AiResearchEvidence[];
  idempotencyKey: string;
  idea: ContentIdea | null;
  intent: "develop_current" | "new_subject";
  ownerId: string;
  provider: AiTextProvider;
  store: AiRunStore;
  subject: string;
  existingContent: readonly string[];
  imageDescription?: string;
  originalRequest?: AiDraftRequest;
}>): Promise<Readonly<{ duplicate: boolean; output: AiDraftOutput | null; runId: string }>> {
  ensureEnabled(input.config);
  const evidence = input.evidence.slice(0, 12);
  const allowedEvidence = new Set(evidence.map((item) => item.id));
  const instructions = draftInstructions(input.draft.formatId);
  const providerInput = draftInput(input.draft, input.idea, input.angle, evidence, input.intent, input.subject, input.existingContent, input.imageDescription);
  const fingerprint = requestFingerprint({ angle: input.angle, draftId: input.draft.id, evidenceIds: [...allowedEvidence].sort(), formatId: input.draft.formatId, intent: input.intent, subject: input.subject, version: input.draft.recordVersion });
  const schema = draftOutputSchema();
  const reservationMicrousd = reserveText(input.config, instructions, providerInput, schema, DRAFT_MAX_OUTPUT_TOKENS);
  const reservation = await input.store.begin({ evidenceIds: [...allowedEvidence], fingerprint, idempotencyKey: input.idempotencyKey, kind: "draft", model: input.provider.model, monthlyBudgetMicrousd: input.config.monthlyBudgetMicrousd, ownerId: input.ownerId, provider: input.provider.id, requestedCount: 1, reservationMicrousd });
  if (reservation.duplicate) return { duplicate: true, output: null, runId: reservation.runId };
  let signal: AbortSignal | undefined;
  try {
    signal = AbortSignal.timeout(input.config.requestTimeoutMs);
    const data = await requestText(input, reservation.runId, { input: providerInput, instructions, maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS, schema, schemaName: "cloud_content_draft", signal });
    const output = validateDraftOutput(data, input.draft.formatId, allowedEvidence);
    if (isNearDuplicate(`${output.title} ${output.caption} ${output.threadPosts.join(" ")}`, input.existingContent)) {
      throw new AiGenerationError("invalid_output", "The generated draft was too similar to existing content.");
    }
    await input.store.complete({
      text: true,
      ownerId: input.ownerId,
      runId: reservation.runId,
      suggestions: [{ kind: "draft", payload: payload(input.originalRequest ? {
        ...output, originalFormat: input.draft.formatId,
        recoveryBinding: generationBinding(input.ownerId, reservation.runId, fingerprint, input.originalRequest,
          allowedEvidence, { createdAt: input.draft.createdAt, formatId: input.draft.formatId }, output),
      } : output), verificationStatus: output.verificationStatus }],
    });
    return { duplicate: false, output, runId: reservation.runId };
  } catch (error) {
    const safe = error instanceof AiGenerationError ? error : new AiGenerationError("provider_failure", "AI draft generation failed.");
    await input.store.fail({ noDispatch: !signal, errorCode: safe.code, ownerId: input.ownerId, runId: reservation.runId });
    throw safe;
  }
}
