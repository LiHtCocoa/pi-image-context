import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** A provider-facing image content block. `data` is base64. */
export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/** A provider-facing text content block. */
export interface TextBlock {
  type: "text";
  text: string;
}

/** Text block exactly as the provider transport accepts it. */
export interface OutTextBlock {
  type: "text";
  text: string;
}

/** Image block exactly as the provider transport accepts it. */
export interface OutImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export type OutBlock = OutTextBlock | OutImageBlock;

/** Loose view of an arbitrary content block. */
export interface LooseBlock {
  type: string;
  [key: string]: unknown;
}

/**
 * One immutable image payload, content-addressed by the sha256 of the exact
 * bytes the model was shown (never re-encoded, see docs/design.md I1).
 */
export interface Asset {
  sha: string;
  mime: string;
  w: number;
  h: number;
  bytes: number;
  /** Absolute path of the spilled file inside the global asset store. */
  path: string;
  /** ISO timestamp of the asset's first sighting. Immutable. */
  createdAt: string;
  origin: {
    tool: string;
    toolCallId?: string;
    sourcePath?: string;
  };
}

/**
 * One appearance of an asset in the transcript. Ordinals are monotone and are
 * never reused or rewound (docs/design.md I2).
 */
export interface Occurrence {
  oc: number;
  sha: string;
  /** Stable slot key: `<messageKey>#m<i>` (marker) or `<messageKey>#i<i>` (raw image). */
  slot: string;
  /**
   * `orphan`: the slot left the payload for good (DCP pruned the message, the
   * branch was dropped, the ledger was reused). It can never be inflated again.
   */
  state: "live" | "stub" | "orphan";
  /** Frozen stub text. Set exactly once, when the occurrence leaves the window. */
  stub?: string;
  firstSeenAt: string;
}

export interface Ledger {
  version: 1;
  nextOrdinal: number;
  assets: Record<string, Asset>;
  occurrences: Occurrence[];
}

export interface ImageContextSources {
  toolResult: boolean;
  userMessage: boolean;
}

export interface ImageContextConfig {
  enabled: boolean;
  /** How many images stay visible in one provider request. */
  visibleImages: number;
  /** `placeholder`: strip base64 at ingress (small session files). `keep`: keep the block, stub at egress. */
  ingressPersist: "placeholder" | "keep";
  sources: ImageContextSources;
  /** When two live occurrences share the same bytes, only the newest one is sent as an image. */
  dedupeIdentical: boolean;
  /** Clamp `visibleImages` with the model's declared `inputLimits.images.maxPerRequest`. */
  respectModelLimit: boolean;
  /** Adapters whose output this plugin sits on, in order. Unknown ids are dropped with a warning. */
  adapterOrder: string[];
  /** Keep the original image block and warn when spilling fails. Never drop silently. */
  failOpen: boolean;
  /** Cap the total asset bytes of the visible set (0 = count only). */
  visibleBytesBudget: number;
  /** Opt-in session-stable system hint telling the model to keep markers in summaries. */
  systemHint: boolean;
  /**
   * What to do with markers found *inside* a text block (a compression summary)
   * instead of in a block of their own.
   *
   * - `revive`: treat them like any other occurrence (image, dup, or frozen stub
   *   per the sliding window). This is what makes images survive `compress`.
   * - `pointer`: never re-send the bytes, always render the frozen stub so the
   *   model keeps a `file:` path to `read` on demand.
   * - `ignore`: leave summary text byte-for-byte untouched.
   */
  summaryMarkers: "revive" | "pointer" | "ignore";
}

export interface AdapterProbe {
  id: string;
  enabled: boolean;
  /** Slot-key prefixes a context manager removed or rewrote; must not be revived. */
  droppedSlotPrefixes?: string[];
  /** Which generation answered the probe, e.g. `pi-dcp` (1.x) or `legacy` (0.11). */
  flavor?: string;
  notes?: string[];
}

export interface ProbeContext {
  messages: readonly AgentMessage[];
  cwd?: string;
  /** Raw session entries, when the host can provide them (tests, diagnostics). */
  entries?: readonly unknown[];
}

/**
 * One context manager plugged into the image pipeline. The image transform runs
 * on that manager's output; adding a manager means adding an adapter, never
 * editing the core (docs/design.md §3.2).
 */
export interface ContextManagerAdapter {
  readonly id: string;
  probe(ctx: ProbeContext): AdapterProbe;
  /** Session events (compaction, tree navigation) reconciled against the ledger. */
  reconcile?(ledger: Ledger, entries: readonly unknown[]): void;
  /** Session-stable system section the adapter wants the model to know. */
  systemSection?(): string | undefined;
}

export type RenderKind = "image" | "dup";

export interface PlannedSlot {
  slot: string;
  oc: number;
  kind: RenderKind;
  /** For `dup`: the occurrence whose image is sent instead. */
  visibleOc?: number;
}

export interface EgressStats {
  liveImages: number;
  stubbedTotal: number;
  newlyStubbed: number[];
  droppedSlots: number;
  inflations: number;
  /** Occurrences retired because their slot is no longer in the payload. */
  orphaned: number[];
}
