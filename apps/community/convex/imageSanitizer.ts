"use node";

import { createHash } from "node:crypto";
import sharp, { type Metadata, type OutputInfo } from "sharp";
import type { AttachmentContentType } from "./exampleContent";
import {
  COMMUNITY_ATTACHMENT_LIMITS,
  communityError,
  validateAttachmentByteSize,
  validateAttachmentContentType,
} from "./policy";

export interface SanitizedImageResult {
  readonly bytes: Uint8Array;
  readonly contentType: AttachmentContentType;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly sha256: string;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const leadingActiveContentPattern =
  /^(?:\ufeff)?[\s\0]*(?:<\?xml|<!doctype|<svg\b|<html\b|<script\b|<iframe\b|<object\b|<embed\b|javascript:)/i;

function matchesBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function detectMagicContentType(bytes: Uint8Array): AttachmentContentType | null {
  if (matchesBytes(bytes, 0, PNG_SIGNATURE)) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) * 0x1000000 +
    (((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0))
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset + 3] ?? 0) * 0x1000000 +
    (((bytes[offset + 2] ?? 0) << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset] ?? 0))
  );
}

function assertCleanContainerBoundaries(
  bytes: Uint8Array,
  contentType: AttachmentContentType,
): void {
  if (contentType === "image/png") {
    let offset = 8;
    let foundIend = false;
    while (offset + 12 <= bytes.length) {
      const chunkLength = readUInt32BE(bytes, offset);
      const type = String.fromCharCode(
        bytes[offset + 4] ?? 0,
        bytes[offset + 5] ?? 0,
        bytes[offset + 6] ?? 0,
        bytes[offset + 7] ?? 0,
      );
      const nextOffset = offset + 12 + chunkLength;
      if (chunkLength > 0x7fffffff || nextOffset > bytes.length) {
        throw communityError("invalid_image", "PNG image data is truncated or corrupted.", {
          field: "file",
        });
      }
      offset = nextOffset;
      if (type === "IEND") {
        foundIend = true;
        break;
      }
    }
    if (!foundIend) {
      throw communityError("invalid_image", "PNG image is missing an end-of-image chunk.", {
        field: "file",
      });
    }
    if (offset < bytes.length) {
      throw communityError(
        "active_content_rejected",
        "Trailing data after the PNG image end is not allowed.",
        { field: "file" },
      );
    }
    return;
  }

  if (contentType === "image/webp") {
    if (bytes.length < 12) {
      throw communityError("invalid_image", "WebP image data is truncated.", { field: "file" });
    }
    const riffSize = readUInt32LE(bytes, 4);
    const declaredEnd = 8 + riffSize;
    if (declaredEnd > bytes.length) {
      throw communityError("invalid_image", "WebP image data is truncated or corrupted.", {
        field: "file",
      });
    }
    const paddedEnd = declaredEnd + (riffSize % 2);
    if (bytes.length > paddedEnd) {
      throw communityError(
        "active_content_rejected",
        "Trailing data after the WebP image container is not allowed.",
        { field: "file" },
      );
    }
    return;
  }

  // JPEG: locate the last EOI (0xFF 0xD9) and reject active/polyglot payloads appended after it.
  let lastEoi = -1;
  for (let i = bytes.length - 2; i >= 2; i -= 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      lastEoi = i + 2;
      break;
    }
  }
  if (lastEoi === -1) {
    throw communityError("invalid_image", "JPEG image is missing an end-of-image marker.", {
      field: "file",
    });
  }
  if (lastEoi < bytes.length) {
    const trailing = bytes.subarray(lastEoi);
    const hasNonPadding = trailing.some((byte) => byte !== 0x00 && byte !== 0xff);
    if (hasNonPadding) {
      throw communityError(
        "active_content_rejected",
        "Trailing data after the JPEG image end is not allowed.",
        { field: "file" },
      );
    }
  }
}

function expectedSharpFormat(contentType: AttachmentContentType): "png" | "jpeg" | "webp" {
  if (contentType === "image/png") return "png";
  if (contentType === "image/jpeg") return "jpeg";
  return "webp";
}

function assertBoundedDimensions(
  width: number | undefined,
  height: number | undefined,
): {
  width: number;
  height: number;
} {
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < COMMUNITY_ATTACHMENT_LIMITS.minDimensionPx ||
    height < COMMUNITY_ATTACHMENT_LIMITS.minDimensionPx
  ) {
    throw communityError("invalid_image", "Screenshot dimensions could not be verified.", {
      field: "file",
    });
  }
  if (
    width > COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx ||
    height > COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx ||
    width * height > COMMUNITY_ATTACHMENT_LIMITS.maxPixels
  ) {
    throw communityError(
      "file_too_large",
      `Screenshots must be at most ${COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx}×${COMMUNITY_ATTACHMENT_LIMITS.maxDimensionPx} pixels.`,
      { field: "file" },
    );
  }
  return { width, height };
}

// Validates, fully decodes, rejects active/polyglot content, strips all metadata by re-encoding
// from raw decoded sRGB pixels, and returns canonical sanitized bytes.
export async function sanitizeUploadedImageBytes(
  rawBytes: Uint8Array,
  rawClaimedContentType: string,
): Promise<SanitizedImageResult> {
  validateAttachmentByteSize(rawBytes.byteLength);
  const contentType = validateAttachmentContentType(rawClaimedContentType);

  const headPreview = Buffer.from(
    rawBytes.buffer,
    rawBytes.byteOffset,
    Math.min(rawBytes.byteLength, 512),
  ).toString("utf8");
  if (leadingActiveContentPattern.test(headPreview)) {
    throw communityError(
      "active_content_rejected",
      "Active content such as SVG or HTML is not allowed. Upload a static PNG, JPEG, or WebP screenshot.",
      { field: "file" },
    );
  }

  const detectedMagic = detectMagicContentType(rawBytes);
  if (!detectedMagic) {
    throw communityError(
      "unsupported_image_format",
      "Only PNG, JPEG, and WebP screenshots are supported.",
      { field: "file" },
    );
  }
  if (detectedMagic !== contentType) {
    throw communityError(
      "unsupported_image_format",
      "The uploaded file does not match its declared image format.",
      { field: "contentType" },
    );
  }

  assertCleanContainerBoundaries(rawBytes, contentType);

  const inputBuffer = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const sharpOptions = {
    limitInputPixels: COMMUNITY_ATTACHMENT_LIMITS.maxPixels,
    failOn: "error" as const,
    animated: false,
  };

  let metadata: Metadata;
  try {
    metadata = await sharp(inputBuffer, sharpOptions).metadata();
  } catch {
    throw communityError(
      "invalid_image",
      "Could not decode this screenshot. Upload a valid PNG, JPEG, or WebP image.",
      { field: "file" },
    );
  }

  if (metadata.format !== expectedSharpFormat(contentType)) {
    throw communityError(
      "unsupported_image_format",
      "The uploaded file does not match its declared image format.",
      { field: "contentType" },
    );
  }
  if ((metadata.pages ?? 1) > 1) {
    throw communityError(
      "unsupported_image_format",
      "Animated images are not supported. Upload a static PNG, JPEG, or WebP screenshot.",
      { field: "file" },
    );
  }
  assertBoundedDimensions(metadata.width, metadata.height);

  let decoded: { data: Buffer; info: OutputInfo };
  try {
    decoded = await sharp(inputBuffer, sharpOptions)
      .rotate()
      .toColorspace("srgb")
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw communityError(
      "invalid_image",
      "Could not decode this screenshot. Upload a valid PNG, JPEG, or WebP image.",
      { field: "file" },
    );
  }

  const { width, height } = assertBoundedDimensions(decoded.info.width, decoded.info.height);
  const rawInput = {
    raw: {
      width,
      height,
      channels: 4 as const,
    },
  };

  let sanitizedBuffer: Buffer;
  try {
    if (contentType === "image/png") {
      sanitizedBuffer = await sharp(decoded.data, rawInput)
        .png({ compressionLevel: 9, palette: false })
        .toBuffer();
    } else if (contentType === "image/jpeg") {
      sanitizedBuffer = await sharp(decoded.data, rawInput)
        .removeAlpha()
        .jpeg({ quality: 85, progressive: false })
        .toBuffer();
    } else {
      sanitizedBuffer = await sharp(decoded.data, rawInput).webp({ quality: 85 }).toBuffer();
    }
  } catch {
    throw communityError(
      "invalid_image",
      "Could not re-encode this screenshot. Try uploading a different PNG, JPEG, or WebP image.",
      { field: "file" },
    );
  }

  validateAttachmentByteSize(sanitizedBuffer.byteLength);
  const sha256 = createHash("sha256").update(sanitizedBuffer).digest("hex");

  return {
    bytes: new Uint8Array(sanitizedBuffer),
    contentType,
    width,
    height,
    sizeBytes: sanitizedBuffer.byteLength,
    sha256,
  };
}
