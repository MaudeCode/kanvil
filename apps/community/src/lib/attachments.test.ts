import { describe, expect, it } from "vite-plus/test";
import { COMMUNITY_ATTACHMENT_LIMITS } from "../../convex/policy.ts";
import {
  extractReadyAttachmentBindings,
  formatAttachmentSize,
  reconcileInterruptedAttachmentDrafts,
  resolveCommunityAttachmentUrl,
  validateClientImageFile,
  type StagedAttachmentDraft,
} from "./attachments.ts";
import { mapCommunityAuthError } from "./auth-client.ts";

describe("community attachment client helpers", () => {
  it("validates bounded PNG, JPEG, and WebP files and rejects unsupported formats or oversize bytes", () => {
    expect(validateClientImageFile({ name: "shot.png", type: "image/png", size: 1024 })).toEqual({
      ok: true,
      contentType: "image/png",
    });
    expect(validateClientImageFile({ name: "photo.jpg", type: "", size: 2048 })).toEqual({
      ok: true,
      contentType: "image/jpeg",
    });
    expect(validateClientImageFile({ name: "clip.webp", type: "image/webp", size: 512 })).toEqual({
      ok: true,
      contentType: "image/webp",
    });

    const svgResult = validateClientImageFile({
      name: "vector.svg",
      type: "image/svg+xml",
      size: 256,
    });
    expect(svgResult.ok).toBe(false);

    const emptyResult = validateClientImageFile({
      name: "empty.png",
      type: "image/png",
      size: 0,
    });
    expect(emptyResult.ok).toBe(false);

    const tooLarge = validateClientImageFile({
      name: "huge.png",
      type: "image/png",
      size: COMMUNITY_ATTACHMENT_LIMITS.maxFileBytes + 1,
    });
    expect(tooLarge.ok).toBe(false);
  });

  it("resolves only visibility-checked Community attachment paths and refuses external or traversal URLs", () => {
    expect(
      resolveCommunityAttachmentUrl(
        "https://community.convex.site/",
        "/api/community-attachments/att-123",
      ),
    ).toBe("https://community.convex.site/api/community-attachments/att-123");
    expect(resolveCommunityAttachmentUrl(null, "/api/community-attachments/att-123")).toBe(
      "/api/community-attachments/att-123",
    );
    expect(
      resolveCommunityAttachmentUrl(
        "https://community.convex.site",
        "https://evil.example/image.png",
      ),
    ).toBeNull();
    expect(
      resolveCommunityAttachmentUrl(
        "https://community.convex.site",
        "/api/community-attachments/../secret",
      ),
    ).toBeNull();
  });

  it("extracts ready attachment bindings, formats sizes, and maps attachment server errors", () => {
    const file = new File(["png"], "shot.png", { type: "image/png" });
    const drafts: StagedAttachmentDraft[] = [
      {
        localId: "1",
        file,
        filename: "shot.png",
        previewObjectUrl: null,
        status: "ready",
        progress: 100,
        altText: "  Narrow layout bug  ",
        stagedUploadId: "staged-1",
      },
      {
        localId: "2",
        file,
        filename: "pending.png",
        previewObjectUrl: null,
        status: "uploading",
        progress: 40,
        altText: "",
      },
    ];
    expect(extractReadyAttachmentBindings(drafts)).toEqual([
      { stagedUploadId: "staged-1", altText: "Narrow layout bug" },
    ]);
    const reconciled = reconcileInterruptedAttachmentDrafts(
      drafts,
      new Set(["2"]),
      "Upload interrupted",
    );
    expect(reconciled[0]?.status).toBe("ready");
    expect(reconciled[1]).toMatchObject({
      localId: "2",
      status: "error",
      progress: 0,
      error: "Upload interrupted",
    });
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(4096)).toBe("4 KB");
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe("2 MB");
    expect(mapCommunityAuthError("file_too_large")).toContain("5 MB");
    expect(mapCommunityAuthError("active_content_rejected")).toContain("SVG");
    expect(mapCommunityAuthError("attachment_quota_exceeded")).toContain("storage");
    expect(mapCommunityAuthError("conflict", undefined, "attachments")).toContain("expired");
  });
});
