import type { Asset } from "./types.ts";

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0B";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}

/**
 * Immutable stub text.
 *
 * Whitelist only: fields that can never change for this (asset, occurrence)
 * pair. Never derived from window position, visible counts, wall-clock "now",
 * or the working directory (see docs/design.md I4) — any of those would rewrite
 * the provider prefix and burn the prompt cache on every request.
 */
export function stubText(asset: Asset, oc: number): string {
  const sha = asset.sha.slice(0, 12);
  const dims = asset.w > 0 && asset.h > 0 ? `${asset.w}x${asset.h}` : "unknown-size";
  return [
    `[img stub oc#${oc} sha:${sha} ${dims} ${asset.mime} ${formatBytes(asset.bytes)} captured ${asset.createdAt}]`,
    `file: ${asset.path}`,
    `re-view: read "${asset.path}"`,
  ].join("\n");
}

export function dupText(asset: Asset, oc: number, visibleOc: number): string {
  const sha = asset.sha.slice(0, 12);
  return `[img dup oc#${oc} sha:${sha} identical bytes to oc#${visibleOc}, already visible in this request]`;
}

/** Text used when the bytes are gone from the asset store. Never silent. */
export function missingAssetText(oc: number, sha: string): string {
  return `[img missing oc#${oc} sha:${sha.slice(0, 12)} bytes unavailable in the asset store]`;
}
