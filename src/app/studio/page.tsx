import type { Metadata } from "next";
import { connection } from "next/server";

import { ContentStudioWorkspace } from "@/components/content/content-studio-workspace";
import { OwnerSessionBar } from "@/components/content/owner-session-bar";
import { PageLayout } from "@/components/workspace/page-layout";
import type { EvidenceOption } from "@/features/content-studio/content-types";
import { getSection } from "@/lib/workspace";
import { listContentEvidence } from "@/server/content/list-content-evidence";
import { requireOwnerPage } from "@/server/auth/owner";
import { isStudioDraftId, loadContentWorkspace } from "@/server/content/workspace-repository";
import { getOwnerAiStatus } from "@/server/ai/status";
import { getAiImagePublicStatus } from "@/server/ai/image-config";
import { listContentMediaAssets } from "@/server/content/media-repository";

export const metadata: Metadata = { title: `${getSection("/studio").title} | Cloud Engineering Agent` };
export const maxDuration = 300;

export default async function Page({ searchParams }: { searchParams: Promise<{ draft?: string | readonly string[] }> }) {
  await connection();
  const ownerId = await requireOwnerPage("/studio");
  const section = getSection("/studio");
  const draftParam = (await searchParams).draft;
  const initialDraftId = isStudioDraftId(draftParam) ? draftParam : undefined;
  if (draftParam !== undefined && !initialDraftId) {
    return <PageLayout title={section.title} description={section.description} eyebrow={section.group}>
      <OwnerSessionBar />
      <p role="alert">This draft link is invalid. Reopen the draft from Ideas.</p>
    </PageLayout>;
  }
  const [evidenceResult, initialState, aiStatus, mediaAssets] = await Promise.all([
    listContentEvidence().then((value) => ({ options: [...value] as readonly EvidenceOption[], unavailable: false })).catch(() => {
      console.error("[content-studio] Optional publisher evidence could not be loaded.");
      return { options: [] as readonly EvidenceOption[], unavailable: true };
    }),
    loadContentWorkspace(ownerId, initialDraftId),
    getOwnerAiStatus(ownerId),
    listContentMediaAssets(ownerId),
  ]);
  const configuredImageStatus = getAiImagePublicStatus();
  const imageStatus = aiStatus.available
    ? configuredImageStatus
    : { ...configuredImageStatus, available: false, reason: "shared_ai_unavailable" as const };
  return (
    <PageLayout title={section.title} description={section.description} eyebrow={section.group}>
      <OwnerSessionBar />
      <ContentStudioWorkspace
        aiStatus={aiStatus}
        imageStatus={imageStatus}
        initialMediaAssets={mediaAssets}
        evidenceOptions={evidenceResult.options}
        evidenceUnavailable={evidenceResult.unavailable}
        initialDraftId={initialDraftId}
        initialState={initialState}
      />
    </PageLayout>
  );
}
