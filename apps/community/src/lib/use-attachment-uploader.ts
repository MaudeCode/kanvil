import { useMemo } from "react";
import { useAction, useMutation } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { AttachmentUploadController } from "./attachments.ts";

export function useCommunityAttachmentUploader(): AttachmentUploadController {
  const beginUploadMutation = useMutation(api.attachments.beginUpload);
  const finalizeUploadAction = useAction(api.attachmentActions.finalizeUpload);
  const discardStagedUploadMutation = useMutation(api.attachments.discardStagedUpload);

  return useMemo<AttachmentUploadController>(
    () => ({
      beginUpload: (input) => beginUploadMutation(input),
      finalizeUpload: (input) =>
        finalizeUploadAction({
          stagedUploadId: input.stagedUploadId,
          rawStorageId: input.rawStorageId,
          claimedContentType: input.claimedContentType,
          ...(input.altText !== undefined ? { altText: input.altText } : {}),
        }),
      discardUpload: (input) => discardStagedUploadMutation(input),
    }),
    [beginUploadMutation, finalizeUploadAction, discardStagedUploadMutation],
  );
}
