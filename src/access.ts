import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { LooseBlock, OutBlock } from "./types.ts";

/** The structural subset of `AgentMessage` this plugin reads. */
export interface MessageShape {
  role: string;
  timestamp?: number;
  toolCallId?: string;
  content?: unknown;
}

/**
 * Single typed boundary for `AgentMessage`.
 *
 * SAFETY: `AgentMessage` is a union of provider message shapes; every field read
 * through this view is runtime-checked by the caller before it is used, so the
 * widening cannot leak an unsafe assumption into the pipeline.
 */
export function shapeOf(message: AgentMessage): MessageShape {
  return message as unknown as MessageShape;
}

/**
 * View inbound tool-result blocks loosely for structural inspection.
 *
 * SAFETY: `OutBlock` is a two-member union whose members have disjoint `type`
 * discriminants; the loose view only ever reads `type`, `text`, `data`, and
 * `mimeType`, each of which exists on both members.
 */
export function asLooseBlocks(blocks: readonly OutBlock[]): LooseBlock[] {
  return blocks as unknown as LooseBlock[];
}

/**
 * Narrow loose blocks back to the two block shapes we construct ourselves.
 *
 * SAFETY: the pipeline only ever builds `{type:"text", text}` or
 * `{type:"image", data, mimeType}` blocks and passes inbound blocks through
 * untouched, so every element already satisfies one of these shapes.
 */
export function asOutBlocks(blocks: readonly LooseBlock[]): OutBlock[] {
  return blocks as unknown as OutBlock[];
}

/**
 * Re-attach block content to an existing message.
 *
 * SAFETY: the spread keeps every field of the original `AgentMessage` and only
 * replaces `content`, which the caller built from that message's own blocks.
 */
export function withContent(message: AgentMessage, content: LooseBlock[]): AgentMessage {
  return { ...message, content } as unknown as AgentMessage;
}
