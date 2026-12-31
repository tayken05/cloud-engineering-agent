import "server-only";

import { and, eq, isNull } from "drizzle-orm";

import { validateIdeaSuggestions } from "@/features/ai-content/validation";
import { blankDraft } from "@/features/content-studio/content-workspace";
import { isStudioDraftId, savePreparedContentPackage } from "@/server/content/workspace-repository";
import {
  aiContentSuggestions as suggestions,
  aiGenerationEvidence as evidenceLinks,
  aiGenerationRuns as runs,
  contentDrafts,
  contentIdeas,
  sourceItems,
  sources,
} from "@/server/db/schema";
import { withDatabaseTransaction } from "@/server/db/transaction";

export class IdeaUnavailable extends Error {}

export async function resolveIdeaDraft(
  ownerId: string,
  suggestionId: string,
  decision: "accept" | "open",
  feedback: string,
) {
  return withDatabaseTransaction(async (tx) => {
    // A second tab waits here and then sees the committed decision.
    const target = and(
      eq(suggestions.id, suggestionId),
      eq(suggestions.ownerId, ownerId),
      eq(suggestions.kind, "idea_batch"),
    );
    const [row] = await tx.select().from(suggestions).where(target).for("update");
    if (!row || row.acceptedDraftId !== null) throw new IdeaUnavailable();

    const ideaId = `idea-${row.id}`;
    if (row.editorialStatus === "accepted") {
      // Older acceptances recorded only the idea. Never manufacture a replacement.
      if (row.acceptedIdeaId !== ideaId) throw new IdeaUnavailable();
      const [idea] = await tx
        .select({ id: contentIdeas.id })
        .from(contentIdeas)
        .where(and(eq(contentIdeas.ownerId, ownerId), eq(contentIdeas.id, ideaId)))
        .for("share");
      const drafts = await tx
        .select({ id: contentDrafts.id })
        .from(contentDrafts)
        .where(and(eq(contentDrafts.ownerId, ownerId), eq(contentDrafts.ideaId, ideaId)))
        .limit(2)
        .for("share");
      if (!idea || drafts.length !== 1 || !isStudioDraftId(drafts[0].id)) {
        throw new IdeaUnavailable();
      }
      return drafts[0].id;
    }
    if (decision === "open" || row.editorialStatus !== "proposed" || row.acceptedIdeaId !== null)
      throw new IdeaUnavailable();

    const [run] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.ownerId, ownerId), eq(runs.id, row.runId)));
    if (!run || run.kind !== "idea_batch" || run.status !== "succeeded" || row.ordinal >= run.requestedCount)
      throw new IdeaUnavailable();

    const records = await tx
      .select({
        id: sourceItems.id,
        title: sourceItems.title,
        publisher: sources.name,
        url: sourceItems.canonicalUrl,
        publishedAt: sourceItems.publishedAt,
      })
      .from(evidenceLinks)
      .innerJoin(sourceItems, eq(sourceItems.id, evidenceLinks.sourceItemId))
      .innerJoin(sources, eq(sources.id, sourceItems.sourceId))
      .where(and(eq(evidenceLinks.ownerId, ownerId), eq(evidenceLinks.runId, row.runId)));
    const byId = new Map(records.map((item) => [item.id, item]));
    const [proposal] = validateIdeaSuggestions({ ideas: [row.payload] }, new Set(byId.keys()), 1);
    if (proposal.verificationStatus !== row.verificationStatus) throw new IdeaUnavailable();
    const evidence = proposal.evidenceSourceItemIds.map((id) => {
      const item = byId.get(id);
      if (!item?.url.startsWith("https://") || !item.title.trim() || !item.publisher.trim()) throw new IdeaUnavailable();
      return { ...item, publishedAt: item.publishedAt?.toISOString() ?? null, verificationLabel: "publisher_record" };
    });

    const now = new Date().toISOString();
    const series = proposal.seriesKey
      ? `Series: ${proposal.seriesKey}${proposal.seriesPosition ? ` · episode ${proposal.seriesPosition}` : ""}.`
      : "";
    const context = [`AI-assisted proposal. ${proposal.whyUseful}`, `Angle: ${proposal.contentAngle}`, series].filter(
      Boolean,
    );
    const review = [`Verification: ${proposal.verificationStatus}.`, ...new Set(proposal.reviewFlags)].join("\n");
    const notes = [...context, review].join("\n");
    const draftId = `draft-${row.id}`;
    await savePreparedContentPackage(
      ownerId,
      {
        id: ideaId,
        subject: proposal.title,
        audience: proposal.audience,
        formatId: proposal.formatId,
        educationalObjective: proposal.educationalObjective,
        engagementStyle: proposal.engagementStyle,
        technicalCategory: proposal.technicalCategory,
        evidence,
        status: "drafted",
        notes: notes.length <= 4000 ? notes : [...context, "See draft for verification and review flags."].join("\n"),
        createdAt: now,
        updatedAt: now,
        recordVersion: 1,
      },
      {
        ...blankDraft(proposal.formatId, now, draftId),
        ideaId,
        title: proposal.title,
        evidence,
        explanation: proposal.educationalObjective,
        moderatorNotes: review,
      },
      tx,
    );

    const changed = await tx
      .update(suggestions)
      .set({
        acceptedIdeaId: ideaId,
        editorialStatus: "accepted",
        editorialFeedback: row.editorialFeedback ?? (feedback.trim() || null),
        updatedAt: new Date(),
      })
      .where(
        and(
          target,
          eq(suggestions.editorialStatus, "proposed"),
          isNull(suggestions.acceptedIdeaId),
          isNull(suggestions.acceptedDraftId),
        ),
      )
      .returning({ id: suggestions.id });
    if (changed.length !== 1) throw new IdeaUnavailable();
    return draftId;
  });
}
