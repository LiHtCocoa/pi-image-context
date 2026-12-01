/**
 * Marker text that stands in for an image in the persisted transcript
 * (`ingressPersist: "placeholder"`).
 *
 * The marker is self-describing on purpose: `oc` keeps ledger identity and
 * `sha` lets a resumed or forked session recover the bytes from the global
 * content-addressed store even if the session ledger is gone.
 *
 * Markers are also the only thing that can survive a context manager's
 * compression, so parsing has to be tolerant in both directions:
 *
 * - **suffix noise**: pi-dcp appends its own alias (`\n@m5@`) to the *last text
 *   block* of every active message, which is exactly where a placeholder marker
 *   lives after a `read` of an image. Exact-match parsing would silently lose
 *   the image there.
 * - **embedded markers**: a compression summary is free text, so a marker can
 *   appear in the middle of a sentence (or of a whole block summary). The
 *   pipeline splits such text around the markers instead of requiring the block
 *   to be nothing but a marker.
 */
const MARKER_SOURCE = "⟦imgctx oc#(\\d+) sha:([0-9a-f]{12})⟧";

/** Global scan; a single text block may carry more than one marker. */
const MARKER_SCAN = new RegExp(MARKER_SOURCE, "g");

/** pi-dcp's trailing alias, e.g. `@m5@` (optionally followed by whitespace). */
const DCP_ALIAS_ONLY = /^@[mb]\d+@$/;

export function formatMarker(oc: number, sha: string): string {
  return `⟦imgctx oc#${oc} sha:${sha.slice(0, 12)}⟧`;
}

export interface ParsedMarker {
  oc: number;
  sha12: string;
}

/** One marker occurrence inside a larger text block. */
export interface MarkerHit extends ParsedMarker {
  start: number;
  /** Exclusive end offset. */
  end: number;
}

/** Every marker in `text`, in order. Never throws on malformed input. */
export function findMarkers(text: string): MarkerHit[] {
  if (!text.includes("⟦imgctx ")) return [];
  const hits: MarkerHit[] = [];
  MARKER_SCAN.lastIndex = 0;
  for (let match = MARKER_SCAN.exec(text); match !== null; match = MARKER_SCAN.exec(text)) {
    const oc = Number(match[1]);
    if (!Number.isSafeInteger(oc) || oc <= 0) continue;
    hits.push({ oc, sha12: match[2]!, start: match.index, end: match.index + match[0].length });
  }
  MARKER_SCAN.lastIndex = 0;
  return hits;
}

/**
 * Parse a text block that is *only* a marker, tolerating the alias suffix a
 * context manager may have appended (`⟦imgctx oc#7 sha:0123456789ab⟧\n@m12@`).
 *
 * Text with surrounding prose returns `undefined` — use `findMarkers` for that.
 */
export function parseMarker(text: string): ParsedMarker | undefined {
  const hits = findMarkers(text);
  if (hits.length !== 1) return undefined;
  const hit = hits[0]!;
  const rest = `${text.slice(0, hit.start)}${text.slice(hit.end)}`.trim();
  if (rest === "" || DCP_ALIAS_ONLY.test(rest)) return { oc: hit.oc, sha12: hit.sha12 };
  return undefined;
}
