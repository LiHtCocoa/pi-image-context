import type { LooseBlock } from "./types.ts";

export interface ImageInfo {
  mime: string;
  w: number;
  h: number;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(buf: Uint8Array): boolean {
  if (buf.length < 24) return false;
  return PNG_MAGIC.every((byte, i) => buf[i] === byte);
}

function gifInfo(buf: Uint8Array): ImageInfo | undefined {
  if (buf.length < 10) return undefined;
  const header = String.fromCharCode(...buf.subarray(0, 6));
  if (header !== "GIF87a" && header !== "GIF89a") return undefined;
  const w = buf[6]! | (buf[7]! << 8);
  const h = buf[8]! | (buf[9]! << 8);
  return { mime: "image/gif", w, h };
}

function jpegInfo(buf: Uint8Array): ImageInfo | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let off = 2;
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) {
      off += 1;
      continue;
    }
    const marker = buf[off + 1]!;
    const len = (buf[off + 2]! << 8) | buf[off + 3]!;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const h = (buf[off + 5]! << 8) | buf[off + 6]!;
      const w = (buf[off + 7]! << 8) | buf[off + 8]!;
      return { mime: "image/jpeg", w, h };
    }
    if (len < 2) break;
    off += 2 + len;
  }
  return undefined;
}

function webpInfo(buf: Uint8Array): ImageInfo | undefined {
  if (buf.length < 30) return undefined;
  const riff = String.fromCharCode(...buf.subarray(0, 4));
  const webp = String.fromCharCode(...buf.subarray(8, 12));
  if (riff !== "RIFF" || webp !== "WEBP") return undefined;
  const chunk = String.fromCharCode(...buf.subarray(12, 16));
  if (chunk === "VP8X") {
    const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { mime: "image/webp", w, h };
  }
  if (chunk === "VP8 ") {
    const w = (buf[26]! | (buf[27]! << 8)) & 0x3fff;
    const h = (buf[28]! | (buf[29]! << 8)) & 0x3fff;
    return { mime: "image/webp", w, h };
  }
  if (chunk === "VP8L") {
    const bits = buf[21]! | (buf[22]! << 8) | (buf[23]! << 16) | (buf[24]! << 24);
    return { mime: "image/webp", w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
  }
  return undefined;
}

/**
 * Best-effort dimensions for the formats pi accepts. Unknown formats fall back
 * to 0x0 so a stub can still be produced (never throws, never blocks spilling).
 */
export function imageInfo(bytes: Uint8Array, mimeHint?: string): ImageInfo {
  if (isPng(bytes)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { mime: "image/png", w: view.getUint32(16), h: view.getUint32(20) };
  }
  const gif = gifInfo(bytes);
  if (gif) return gif;
  const jpeg = jpegInfo(bytes);
  if (jpeg) return jpeg;
  const webp = webpInfo(bytes);
  if (webp) return webp;
  return { mime: mimeHint ?? "application/octet-stream", w: 0, h: 0 };
}

export function extensionForMime(mime: string): string {
  switch (mime) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return "bin";
  }
}

export function isImageBlock(block: unknown): block is { type: "image"; data: string; mimeType: string } {
  if (typeof block !== "object" || block === null) return false;
  const b = block as LooseBlock;
  return b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string";
}
