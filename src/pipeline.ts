import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { shapeOf, withContent } from "./access.ts";
import { sha12 } from "./hash.ts";
import { findMarkers, formatMarker, parseMarker } from "./marker.ts";
import type { ParsedMarker } from "./marker.ts";
import { computePlan } from "./plan.ts";
import { dupText, missingAssetText, stubText } from "./stub.ts";
import type { AssetStore } from "./store/assets.ts";
import type { LedgerStore } from "./store/ledger.ts";
import type {
  Asset,
  ContextManagerAdapter,
  EgressStats,
  ImageContextConfig,
  LooseBlock,
  Occurrence,
  OutBlock,
  OutImageBlock,
  PlannedSlot,
} from "./types.ts";

/* ------------------------------------------------------------------ slots */

/** DCP-compatible message key: tool results by call id, everything else by role+timestamp+counter. */
export function messageKeys(messages: readonly AgentMessage[]): string[] {
  const counters = new Map<string, number>();
  return messages.map((msg) => {
    const shape = shapeOf(msg);
    if (shape.role === "toolResult") return `toolResult:${shape.toolCallId ?? "?"}`;
    const stamp = `${shape.role}:${shape.timestamp ?? 0}`;
    const counter = counters.get(stamp) ?? 0;
    counters.set(stamp, counter + 1);
    return `${stamp}:${counter}`;
  });
}

type RawContent = { kind: "blocks"; blocks: LooseBlock[] } | { kind: "string"; text: string };

/**
 * Read a message body in either shape a provider transport accepts. Context
 * managers that fold ranges inject plain-string summaries (pi-dcp 1.x does), so
 * string content must be scannable, not skipped.
 */
function rawContentOf(msg: AgentMessage): RawContent | undefined {
  const content = shapeOf(msg).content;
  if (typeof content === "string") return { kind: "string", text: content };
  if (!Array.isArray(content)) return undefined;
  return { kind: "blocks", blocks: content as LooseBlock[] };
}

function isImage(block: { type: string; data?: unknown; mimeType?: unknown }): block is OutImageBlock {
  return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
}

function textOf(block: LooseBlock): string | undefined {
  return block.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

/* ---------------------------------------------------------------- ingress */

export interface IngressInput {
  toolName: string;
  toolCallId: string;
  content: readonly OutBlock[];
}

export interface IngressResult {
  content: OutBlock[];
  changed: boolean;
  spooled: number;
  occurrences: Occurrence[];
  errors: string[];
}

/**
 * Spill tool-result images to the content-addressed store.
 *
 * `placeholder` mode swaps the base64 block for a marker so the persisted
 * transcript never carries image bytes; `keep` mode only spills and lets
 * egress stub later. Either way the bytes exist on disk before any other
 * context manager can decide to drop the message.
 */
export async function ingestToolResult(options: {
  ledger: LedgerStore;
  assets: AssetStore;
  config: ImageContextConfig;
  now: () => string;
  input: IngressInput;
}): Promise<IngressResult> {
  const { config, input, ledger, assets } = options;
  const source = [...input.content];
  if (!config.enabled || !config.sources.toolResult) {
    return { content: source, changed: false, spooled: 0, occurrences: [], errors: [] };
  }

  const key = `toolResult:${input.toolCallId}`;
  const out: OutBlock[] = [];
  const occurrences: Occurrence[] = [];
  const errors: string[] = [];
  let changed = false;
  let markerIdx = 0;
  let imageIdx = 0;

  for (const block of input.content) {
    if (!isImage(block)) {
      out.push(block);
      continue;
    }
    const slot = config.ingressPersist === "keep" ? `${key}#i${imageIdx}` : `${key}#m${markerIdx}`;
    try {
      const at = options.now();
      const asset = await assets.put(block.data, block.mimeType, {
        tool: input.toolName,
        toolCallId: input.toolCallId,
      }, at);
      ledger.registerAsset(asset);
      const occ = ledger.occurrence(slot) ?? ledger.createOccurrence(slot, asset.sha, at);
      occurrences.push(occ);
      if (config.ingressPersist === "placeholder") {
        out.push({ type: "text", text: formatMarker(occ.oc, asset.sha) });
        changed = true;
      } else {
        out.push(block);
      }
      markerIdx += 1;
      imageIdx += 1;
    } catch (error) {
      errors.push(`${(error as Error).message}`);
      // fail-open: never drop an image silently
      out.push(block);
      markerIdx += 1;
      imageIdx += 1;
    }
  }

  return { content: out, changed, spooled: occurrences.length, occurrences, errors };
}

/* ----------------------------------------------------------------- egress */

/**
 * One position in a message body, after markers have been separated from prose.
 *
 * `marker` slots keep the exact original text: a placeholder marker may carry a
 * context manager's alias suffix (`\n@m5@`) or sit inside a summary sentence,
 * and both must survive byte-for-byte when the image is not re-sent.
 */
type RenderSlot =
  | { kind: "static"; block: LooseBlock }
  | {
      kind: "marker";
      slot: string;
      parsed: ParsedMarker;
      markerText: string;
      /** True when the marker sits inside a larger text block (a summary). */
      embedded: boolean;
      occ?: Occurrence;
      asset?: Asset;
    }
  | { kind: "image"; slot: string; block: OutImageBlock; occ?: Occurrence; asset?: Asset };

interface Candidate {
  slot: string;
  occ: Occurrence;
  bytes: number;
  /** `summaryMarkers: "pointer"` keeps the bytes off the wire for summary markers. */
  forceStub: boolean;
}

function assetForMarker(ledger: LedgerStore, parsed: ParsedMarker): Asset | undefined {
  const byOcc = ledger.data.occurrences.find((o) => o.oc === parsed.oc);
  if (byOcc) {
    const asset = ledger.asset(byOcc.sha);
    if (asset) return asset;
  }
  for (const asset of Object.values(ledger.data.assets)) {
    if (sha12(asset.sha) === parsed.sha12) return asset;
  }
  return undefined;
}

export interface EgressResult {
  messages: AgentMessage[];
  stats: EgressStats;
  changed: boolean;
}

/**
 * Rehydrate the newest occurrences and freeze everything older into stubs.
 *
 * Runs in `context_with_system` so it always executes after every `context`
 * handler — i.e. on top of whatever DCP (or another manager) produced —
 * regardless of extension load order.
 *
 * Two things changed with pi-dcp 1.x and are handled here rather than in an
 * adapter, because they are about *reading* the payload, not about the manager:
 *
 * 1. DCP appends its own alias (`\n@m5@`) to the last text block of every active
 *    message, which is where a placeholder marker lives after a `read` of an
 *    image. Marker parsing tolerates that suffix (`src/marker.ts`).
 * 2. A compression summary is free text, so markers the model copied into it are
 *    embedded rather than standalone. Text blocks are split around every marker,
 *    and `summaryMarkers` decides whether those bytes are re-sent, downgraded to
 *    a frozen stub, or left alone.
 */
export async function applyEgress(options: {
  messages: AgentMessage[];
  ledger: LedgerStore;
  assets: AssetStore;
  config: ImageContextConfig;
  adapters: ContextManagerAdapter[];
  now: () => string;
  entries?: readonly unknown[];
  modelMaxPerRequest?: number;
  onPlan?: (plan: { visible: PlannedSlot[]; stubbed: Array<{ slot: string; occ: Occurrence }>; newlyStubbed: number[] }) => void;
}): Promise<EgressResult> {
  const { messages, ledger, assets, config, adapters } = options;
  const keys = messageKeys(messages);

  const droppedPrefixes: string[] = [];
  for (const adapter of adapters) {
    const probe = adapter.probe({ messages, entries: options.entries });
    if (!probe.enabled) continue;
    for (const prefix of probe.droppedSlotPrefixes ?? []) droppedPrefixes.push(prefix);
  }
  const isDropped = (slot: string): boolean => droppedPrefixes.some((prefix) => slot.startsWith(prefix));

  const candidates: Candidate[] = [];
  const rewrites = new Map<number, RenderSlot[]>();
  const blocksByIndex = new Map<number, LooseBlock[]>();
  let inflations = 0;

  for (let i = 0; i < messages.length; i++) {
    const raw = rawContentOf(messages[i]!);
    if (!raw) continue;
    const key = keys[i]!;
    const slots: RenderSlot[] = [];
    let markerIdx = 0;
    let imageIdx = 0;
    let sawMarker = false;
    let sawImage = false;
    let previousWasPureMarker = false;

    const pushText = (text: string): void => {
      previousWasPureMarker = false;
      if (text.length > 0) slots.push({ kind: "static", block: { type: "text", text } });
    };

    const handleText = (text: string): void => {
      const pure = parseMarker(text);
      if (pure) {
        slots.push({ kind: "marker", slot: `${key}#m${markerIdx++}`, parsed: pure, markerText: text, embedded: false });
        sawMarker = true;
        previousWasPureMarker = true;
        return;
      }
      previousWasPureMarker = false;
      if (config.summaryMarkers === "ignore") {
        pushText(text);
        return;
      }
      const hits = findMarkers(text);
      if (hits.length === 0) {
        pushText(text);
        return;
      }
      let cursor = 0;
      for (const hit of hits) {
        const before = text.slice(cursor, hit.start);
        if (before.length > 0) pushText(before);
        slots.push({
          kind: "marker",
          slot: `${key}#m${markerIdx++}`,
          parsed: { oc: hit.oc, sha12: hit.sha12 },
          markerText: text.slice(hit.start, hit.end),
          embedded: true,
        });
        sawMarker = true;
        cursor = hit.end;
      }
      const after = text.slice(cursor);
      if (after.length > 0) pushText(after);
    };

    if (raw.kind === "string") {
      handleText(raw.text);
    } else {
      for (const block of raw.blocks) {
        const text = textOf(block);
        if (text !== undefined) {
          handleText(text);
          continue;
        }
        if (isImage(block)) {
          const wasAfterMarker = previousWasPureMarker;
          previousWasPureMarker = false;
          // Inflation artifact from a previous pass: skip, keep idempotency (I5).
          if (wasAfterMarker) continue;
          slots.push({ kind: "image", slot: `${key}#i${imageIdx++}`, block });
          sawImage = true;
          continue;
        }
        pushText("");
        previousWasPureMarker = false;
        slots.push({ kind: "static", block });
      }
    }

    if (!sawMarker && !sawImage) continue;
    rewrites.set(i, slots);
  }

  // Resolve every slot against the ledger, then decide the window.
  for (const [index, slots] of rewrites) {
    const message = messages[index]!;
    for (let s = 0; s < slots.length; s++) {
      const slot = slots[s]!;
      if (slot.kind === "static") continue;

      if (slot.kind === "image") {
        if (isDropped(slot.slot)) {
          slots.splice(s, 1);
          s -= 1;
          continue;
        }
        const at = options.now();
        try {
          const asset = await assets.put(
            slot.block.data,
            slot.block.mimeType,
            { tool: "unknown", toolCallId: shapeOf(message).toolCallId },
            at,
          );
          ledger.registerAsset(asset);
          const occ = ledger.occurrence(slot.slot) ?? ledger.createOccurrence(slot.slot, asset.sha, at);
          slot.occ = occ;
          slot.asset = asset;
          candidates.push({ slot: slot.slot, occ, bytes: asset.bytes, forceStub: false });
        } catch {
          // fail-open: an unspillable image stays visible rather than vanishing
          inflations += 1;
        }
        continue;
      }

      if (isDropped(slot.slot)) {
        slots[s] = { kind: "static", block: { type: "text", text: slot.markerText } };
        continue;
      }
      const asset = assetForMarker(ledger, slot.parsed);
      const occ = asset
        ? ledger.occurrence(slot.slot) ?? ledger.createOccurrence(slot.slot, asset.sha, options.now())
        : ledger.occurrence(slot.slot);
      if (!asset || !occ) {
        slots[s] = { kind: "static", block: { type: "text", text: missingAssetText(slot.parsed.oc, slot.parsed.sha12) } };
        continue;
      }
      ledger.registerAsset(asset);
      slot.asset = asset;
      slot.occ = occ;
      candidates.push({
        slot: slot.slot,
        occ,
        bytes: asset.bytes,
        forceStub: config.summaryMarkers === "pointer" && slot.embedded,
      });
    }
  }

  const plannedCandidates = candidates.filter((candidate) => !candidate.forceStub);
  const planned = computePlan({
    candidates: plannedCandidates.map((c) => ({ slot: c.slot, occ: c.occ, bytes: c.bytes })),
    visibleImages: config.visibleImages,
    dedupeIdentical: config.dedupeIdentical,
    respectModelLimit: config.respectModelLimit,
    modelMaxPerRequest: options.modelMaxPerRequest,
    visibleBytesBudget: config.visibleBytesBudget,
  });

  const kindBySlot = new Map(planned.visible.map((p) => [p.slot, p]));
  const newlyStubbed: number[] = [];

  /** Freeze (or reuse) the immutable stub text for an occurrence. */
  const renderStub = (occ: Occurrence, asset: Asset): string => {
    const before = occ.state;
    ledger.stub(occ);
    if (before === "live") newlyStubbed.push(occ.oc);
    return occ.stub ?? stubText(asset, occ.oc);
  };

  for (const [index, slots] of rewrites) {
    const out: LooseBlock[] = [];
    for (const slot of slots) {
      if (slot.kind === "static") {
        out.push(slot.block);
        continue;
      }
      if (slot.kind === "image") {
        const { occ, asset } = slot;
        if (!occ || !asset) {
          out.push({ type: "image", data: slot.block.data, mimeType: slot.block.mimeType });
          continue;
        }
        const plannedSlot = kindBySlot.get(slot.slot);
        if (plannedSlot?.kind === "dup") {
          out.push({ type: "text", text: dupText(asset, occ.oc, plannedSlot.visibleOc ?? plannedSlot.oc) });
          continue;
        }
        if (plannedSlot?.kind === "image") {
          const base64 = assets.base64(asset.sha, asset.mime);
          if (!base64) {
            out.push({ type: "text", text: missingAssetText(occ.oc, asset.sha) });
            continue;
          }
          out.push({ type: "image", data: base64, mimeType: asset.mime });
          inflations += 1;
          continue;
        }
        // keep mode: the block is already the image, freeze it into a stub.
        out.push({ type: "text", text: renderStub(occ, asset) });
        continue;
      }

      const { occ, asset } = slot;
      if (!occ || !asset) {
        out.push({ type: "text", text: missingAssetText(slot.parsed.oc, slot.parsed.sha12) });
        continue;
      }
      const plannedSlot = kindBySlot.get(slot.slot);
      if (plannedSlot?.kind === "dup") {
        out.push({ type: "text", text: dupText(asset, occ.oc, plannedSlot.visibleOc ?? plannedSlot.oc) });
        continue;
      }
      if (plannedSlot?.kind === "image") {
        const base64 = assets.base64(asset.sha, asset.mime);
        if (!base64) {
          out.push({ type: "text", text: missingAssetText(occ.oc, asset.sha) });
          continue;
        }
        // placeholder mode: the marker text stays as the durable pointer, the
        // image follows it (including any alias suffix a manager appended).
        out.push({ type: "text", text: slot.markerText });
        out.push({ type: "image", data: base64, mimeType: asset.mime });
        inflations += 1;
        continue;
      }
      out.push({ type: "text", text: renderStub(occ, asset) });
    }
    blocksByIndex.set(index, out);
  }

  // Retire occurrences whose slot left the payload for good: a DCP prune, a
  // folded-out compression range, a dropped branch, or a ledger carried over
  // from another session. They can never be inflated again, so keeping them
  // `live` only pollutes the window accounting and `/imgctx`.
  const seenSlots = new Set(candidates.map((candidate) => candidate.slot));
  const orphaned: number[] = [];
  for (const occ of ledger.data.occurrences) {
    if (occ.state !== "live" || seenSlots.has(occ.slot)) continue;
    occ.state = "orphan";
    orphaned.push(occ.oc);
    ledger.markDirty();
  }

  const outMessages = messages.map((msg, index) => {
    const blocks = blocksByIndex.get(index);
    if (!blocks) return msg;
    return withContent(msg, blocks);
  });

  const stats: EgressStats = {
    liveImages: planned.visible.filter((p) => p.kind === "image").length,
    stubbedTotal: ledger.data.occurrences.filter((o) => o.state === "stub").length,
    newlyStubbed,
    droppedSlots: candidates.filter((c) => isDropped(c.slot)).length,
    inflations,
    orphaned,
  };

  options.onPlan?.({ visible: planned.visible, stubbed: planned.stubbed, newlyStubbed });

  return { messages: outMessages, stats, changed: blocksByIndex.size > 0 };
}

