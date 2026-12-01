import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { shapeOf } from "../access.ts";
import type { AdapterProbe, ContextManagerAdapter, Ledger, ProbeContext } from "../types.ts";

/**
 * DCP's fixed placeholder for pruned tool output.
 *
 * `@pi-vault/pi-dcp` 0.11 replaced a pruned result with this exact string
 * (`src/messages/prune.ts`). `pi-dcp` 1.x has no such placeholder — it replaces
 * the content with a `[DCP deduped: …]` note — but old sessions and old installs
 * still carry it, so both generations are recognised.
 */
export const DCP_PRUNED_OUTPUT_TEXT =
  "[Output removed to save context - information superseded or no longer needed]";

/** `pi-dcp` 1.x passive pruning: the result was dropped as a duplicate call. */
export const PI_DCP_DEDUPED_PREFIX = "[DCP deduped:";

/** Custom entry types that prove a DCP generation is installed on this branch. */
export const DCP_LEGACY_STATE_ENTRY = "pi-dcp-state";
export const PI_DCP_BLOCK_ENTRY = "pi-dcp:block";

/**
 * Session-stable hint (opt-in, `systemHint: true`). Compression replaces whole
 * ranges with an authored summary; keeping our markers inside that summary is
 * the only way an image pointer survives compaction.
 */
export const DCP_IMAGE_SUMMARY_CONVENTION = [
  "When you compress or summarize any range that contains lines like ⟦imgctx oc#17 sha:0123456789ab⟧,",
  "copy those markers verbatim into the summary (pi-dcp `compress`, `/compact`, or any other fold).",
  "They are durable pointers to image files on disk (the matching `[img stub …]` block carries the",
  "`file:` path) and must never be paraphrased away: dropping one loses the image for the rest of the",
  "session, while keeping it lets the harness re-inflate or re-read the exact bytes.",
].join(" ");

function blockTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as { type?: string; text?: string };
    if (b.type === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out;
}

/**
 * Did a DCP generation replace this tool result with its own note?
 *
 * Both generations throw the original blocks away, so anything we spilled into
 * that result is unrecoverable *in the payload* (the bytes stay on disk).
 */
export function isDcpDroppedResult(message: AgentMessage): boolean {
  const shape = shapeOf(message);
  if (shape.role !== "toolResult") return false;
  const texts = blockTexts(shape.content);
  if (texts.length === 0) return false;
  if (texts.length === 1) {
    const only = texts[0]!.trim();
    if (only === DCP_PRUNED_OUTPUT_TEXT) return true;
    if (only.startsWith(PI_DCP_DEDUPED_PREFIX)) return true;
  }
  return texts.some((text) => text.trim() === DCP_PRUNED_OUTPUT_TEXT);
}

function toolCallIdOf(message: AgentMessage): string | undefined {
  const id = shapeOf(message).toolCallId;
  return typeof id === "string" ? id : undefined;
}

/**
 * Which DCP generation wrote this session, judged from the branch entries.
 * Scanning from the tail: both generations append their entries.
 */
export function detectDcpFlavor(entries: readonly unknown[] | undefined): "pi-dcp" | "legacy" | undefined {
  if (!entries) return undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as { type?: string; customType?: string };
    if (e.type !== "custom") continue;
    if (e.customType === PI_DCP_BLOCK_ENTRY) return "pi-dcp";
    if (e.customType === DCP_LEGACY_STATE_ENTRY) return "legacy";
  }
  return undefined;
}

/**
 * Adapter for DCP — both `@pi-vault/pi-dcp` 0.11 (legacy) and `pi-dcp` 1.x.
 *
 * The ordering contract ("run on DCP's output") comes from pi itself: our egress
 * runs in `context_with_system`, which pi dispatches after every `context`
 * handler, so DCP's rewrites are already applied. The adapter therefore only
 * has to (a) report which tool results DCP swallowed so they are never revived,
 * and (b) reconcile ledger state across compaction, keeping ordinals intact.
 *
 * Everything else DCP does needs no adapter help:
 * - folded-out messages simply disappear from the payload, so their occurrences
 *   are retired as orphans by the egress pass;
 * - block summaries are ordinary text, so markers the model copied into them are
 *   found by the regular marker scan (see `src/marker.ts`);
 * - the `@mN@` alias DCP appends to the last text block of a message no longer
 *   breaks marker parsing.
 */
export function createDcpAdapter(): ContextManagerAdapter {
  return {
    id: "dcp",
    probe(ctx: ProbeContext): AdapterProbe {
      const droppedSlotPrefixes: string[] = [];
      for (const message of ctx.messages) {
        if (!isDcpDroppedResult(message)) continue;
        const id = toolCallIdOf(message);
        if (id) droppedSlotPrefixes.push(`toolResult:${id}`);
      }
      const flavor = detectDcpFlavor(ctx.entries);
      const enabled = droppedSlotPrefixes.length > 0 || flavor !== undefined;
      const probe: AdapterProbe = { id: "dcp", enabled, droppedSlotPrefixes };
      if (flavor) probe.flavor = flavor;
      if (!enabled) {
        probe.notes = [
          `no DCP state entry observed yet (looked for "${PI_DCP_BLOCK_ENTRY}" and "${DCP_LEGACY_STATE_ENTRY}")`,
        ];
      }
      return probe;
    },
    systemSection(): string {
      return DCP_IMAGE_SUMMARY_CONVENTION;
    },
    reconcile(ledger: Ledger): void {
      // Compression rewrites the prefix but not occurrence identity: the slot
      // index is rebuilt, ordinals and frozen stubs stay exactly as they were.
      const maxOc = ledger.occurrences.reduce((max, occ) => Math.max(max, occ.oc), 0);
      ledger.nextOrdinal = Math.max(ledger.nextOrdinal, maxOc + 1);
    },
  };
}
