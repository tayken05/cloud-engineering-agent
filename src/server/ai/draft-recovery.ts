import "server-only";

import { and, eq } from "drizzle-orm";
import { generationBinding } from "@/features/ai-content/service";
import type { AiDraftRequest, AiPreparePostRequest } from "@/features/ai-content/types";
import { validateDraftOutput, validatePreparedPostOutput } from "@/features/ai-content/validation";
import { CONTENT_FORMAT_IDS } from "@/features/content-studio/content-formats";
import type { EvidenceReference } from "@/features/content-studio/content-types";
import { saveContentDraft, savePreparedContentPackage } from "@/server/content/workspace-repository";
import {
  aiContentSuggestions as suggestions, aiGenerationEvidence as evidenceRows,
  aiGenerationRuns as runs, contentDrafts, sourceItems, sources,
} from "@/server/db/schema";
import { withDatabaseTransaction } from "@/server/db/transaction";

type Request = AiPreparePostRequest | AiDraftRequest;

export class RecoveryUnavailable extends Error {
  constructor() {
    super("No matching saved result can be applied safely. Check the current draft and its history before starting another request.");
  }
}

// Only a genuinely absent key may proceed to generation, and only on a fresh request.
export async function applySavedGeneration(ownerId: string, request: Request, expectedRunId?: string) {
  return withDatabaseTransaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(and(
      eq(runs.ownerId, ownerId), eq(runs.idempotencyKey, request.idempotencyKey),
    )).for("update");
    if (!run && !expectedRunId) return null;
    if (!run || run.ownerId !== ownerId || run.idempotencyKey !== request.idempotencyKey ||
        (expectedRunId && run.id !== expectedRunId) || run.kind !== "draft" || run.requestedCount !== 1 || run.status !== "succeeded") {
      throw new RecoveryUnavailable();
    }

    const rows = await tx.select().from(suggestions).where(and(
      eq(suggestions.ownerId, ownerId), eq(suggestions.runId, run.id),
    )).for("update");
    const row = rows[0];
    if (rows.length !== 1 || !row || row.ownerId !== ownerId || row.runId !== run.id ||
        row.ordinal !== 0 || row.kind !== "draft" || row.acceptedIdeaId !== null) throw new RecoveryUnavailable();

    const records = await tx.select({
      id: evidenceRows.sourceItemId, title: sourceItems.title, publisher: sources.name,
      publishedAt: sourceItems.publishedAt, url: sourceItems.originalUrl,
    }).from(evidenceRows).innerJoin(sourceItems, eq(sourceItems.id, evidenceRows.sourceItemId))
      .innerJoin(sources, eq(sources.id, sourceItems.sourceId))
      .where(and(eq(evidenceRows.ownerId, ownerId), eq(evidenceRows.runId, run.id)));
    const allowed = new Set(records.map(item => item.id));
    const references = (ids: readonly string[]): EvidenceReference[] => records
      .filter(item => ids.includes(item.id))
      .map(item => {
        // The workspace parser drops invalid references. Never silently lose a link.
        if (!item.url.startsWith("https://") || !item.title.trim() || !item.publisher.trim()) throw new RecoveryUnavailable();
        return { ...item, publishedAt: item.publishedAt?.toISOString() ?? null, verificationLabel: "publisher_record" };
      });

    const draftId = "draftId" in request ? request.draftId : `draft-${run.id}`;
    const accepted = row.editorialStatus === "accepted";
    if (row.acceptedDraftId !== (accepted ? draftId : null)) throw new RecoveryUnavailable();
    const [draft] = await tx.select().from(contentDrafts).where(and(
      eq(contentDrafts.ownerId, ownerId), eq(contentDrafts.id, draftId),
    )).for("update");
    if (draft && (draft.ownerId !== ownerId || draft.id !== draftId)) throw new RecoveryUnavailable();
    if (accepted && !draft) throw new RecoveryUnavailable();

    const { recoveryBinding, originalFormat, ...payload } = row.payload;
    const format = CONTENT_FORMAT_IDS.find(value => value === originalFormat);
    if ("draftId" in request && (!draft || !format)) throw new RecoveryUnavailable();
    const target = "draftId" in request && draft ? { createdAt: draft.createdAt.toISOString(), formatId: format } : null;
    if (recoveryBinding !== generationBinding(ownerId, run.id, run.requestFingerprint, request, allowed, target, payload)) {
      throw new RecoveryUnavailable();
    }

    async function decide(status: "accepted" | "rejected", rationale?: string) {
      const updated = await tx.update(suggestions).set({
        editorialStatus: status, acceptedDraftId: status === "accepted" ? draftId : null,
        editorialFeedback: row.editorialFeedback ?? rationale, updatedAt: new Date(),
      }).where(and(eq(suggestions.ownerId, ownerId), eq(suggestions.runId, run.id),
        eq(suggestions.id, row.id), eq(suggestions.editorialStatus, "proposed"))).returning({ id: suggestions.id });
      if (updated.length !== 1) throw new RecoveryUnavailable();
    }

    if ("draftId" in request) {
      if (!draft || !format || row.editorialStatus === "rejected") throw new RecoveryUnavailable();
      const output = validateDraftOutput(payload, format, allowed);
      if (accepted) return { draftId, recovered: true };
      if (draft.recordVersion !== request.expectedVersion || draft.formatId !== format) throw new RecoveryUnavailable();
      await saveContentDraft(ownerId, {
        ...draft,
        caption: output.caption,
        evidence: references(output.evidenceSourceItemIds),
        explanation: output.explanation,
        ideaId: request.intent === "new_subject" ? null : draft.ideaId,
        imageAltText: output.mediaRecommendation.altText,
        imagePrompt: output.mediaRecommendation.imagePrompt,
        mediaPath: output.mediaRecommendation.path,
        moderatorNotes: [output.moderatorNotes, `AI verification: ${output.verificationStatus}.`, ...output.reviewFlags].filter(Boolean).join("\n"),
        pollOptions: output.pollOptions,
        status: output.verificationStatus === "needs_review" || output.reviewFlags.length > 0 ? "needs_review" : "ready_for_review",
        threadPosts: output.threadPosts,
        title: output.title,
        updatedAt: new Date().toISOString(),
        visual: output.visual,
      }, tx);
      await decide("accepted");
      return { draftId };
    } else {
      const generated = validatePreparedPostOutput(payload, allowed, "stored");
      if (!generated.worthPublishing) {
        if (accepted) throw new RecoveryUnavailable();
        if (row.editorialStatus === "proposed") await decide("rejected", generated.selectionRationale);
        return { noOpportunity: true, message: generated.selectionRationale };
      }
      if (!generated.idea || !generated.draft || generated.selectedCandidateIndex === null ||
          row.editorialStatus === "rejected") throw new RecoveryUnavailable();
      if (accepted) return { draftId, recovered: true, mediaPath: draft?.mediaPath };
      if (draft) throw new RecoveryUnavailable();
      const { draft: output, idea, selectionRationale } = generated;
      const selectedCandidate = generated.candidates[generated.selectedCandidateIndex];
      if (!selectedCandidate) throw new RecoveryUnavailable();
      const now = new Date().toISOString();
      const ideaId = `idea-${run.id}`;
      const ideaEvidence = references(idea.evidenceSourceItemIds);
      const draftEvidence = references(output.evidenceSourceItemIds);
      const needsReview = output.verificationStatus === "needs_review" || output.reviewFlags.length > 0 || output.mediaRecommendation.path !== "text_only";
      await savePreparedContentPackage(ownerId, {
        audience: idea.audience,
        createdAt: now,
        educationalObjective: idea.editorialPurpose,
        engagementStyle: idea.engagementStyle,
        evidence: ideaEvidence,
        formatId: idea.formatId,
        id: ideaId,
        notes: [
          `Prepared by the newsroom. ${idea.whyInteresting}`,
          `Central premise: ${selectedCandidate.centralPremise}`,
          `Selected premise: ${selectionRationale}`,
          `Angle: ${idea.contentAngle}`,
          `Creative approach: ${selectedCandidate.creativeApproach}`,
          `Reader experience: ${selectedCandidate.readerExperience}`,
          `Evidence basis: ${selectedCandidate.evidenceBasis}.`,
          `Verification: ${idea.verificationStatus}.`,
          ...selectedCandidate.editorialRisks.map((risk) => `Editorial risk: ${risk}`),
          ...idea.reviewFlags,
        ].filter(Boolean).join("\n"),
        recordVersion: 1,
        status: "drafted",
        subject: idea.title,
        technicalCategory: idea.technicalCategory,
        updatedAt: now,
      }, {
        caption: output.caption,
        createdAt: now,
        evidence: draftEvidence,
        explanation: output.explanation,
        formatId: idea.formatId,
        id: draftId,
        ideaId,
        imageAltText: output.mediaRecommendation.altText,
        imagePrompt: output.mediaRecommendation.imagePrompt,
        mediaPath: output.mediaRecommendation.path,
        moderatorNotes: [
          output.moderatorNotes,
          `AI verification: ${output.verificationStatus}.`,
          `Media decision: ${output.mediaRecommendation.rationale}`,
          ...output.reviewFlags,
        ].filter(Boolean).join("\n"),
        pollOptions: output.pollOptions,
        recordVersion: 1,
        revisions: [],
        status: needsReview ? "needs_review" : "ready_for_review",
        threadPosts: output.threadPosts,
        title: output.title,
        updatedAt: now,
        visual: output.visual,
      }, tx);
      await decide("accepted");
      return { draftId, mediaPath: output.mediaRecommendation.path };
    }
  });
}
