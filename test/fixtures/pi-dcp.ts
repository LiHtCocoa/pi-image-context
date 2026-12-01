/**
 * Reproduces the parts of `pi-dcp` 1.x this plugin must interoperate with.
 *
 * Fidelity notes (read from `pi-dcp/src/projector.ts` and `src/index.ts`):
 *
 * - it rewrites the conversation in a `context` handler only, never in
 *   `context_with_system`, so our egress always runs after it;
 * - a compression block is persisted as one `pi-dcp:block` custom entry;
 * - folded-out messages are replaced by a **single user message whose content is
 *   a plain string** (`[DCP Block #b1 | depth:0 | …]\n<summary>`), and a block
 *   that lands immediately before an active user message is merged into it;
 * - it appends its alias (`\n@m5@`) to the **last text block of every active
 *   message** — including a tool result that now holds only our marker;
 * - passive pruning replaces a deduplicated tool result with a fixed note.
 */
export interface PiDcpBlock {
  /** Runtime alias, e.g. `b1`. */
  alias: string;
  title: string;
  /** Model-authored summary; may quote `⟦imgctx …⟧` markers verbatim. */
  summary: string;
  /** Which transcript messages this block covers (they disappear from the payload). */
  covers: (message: Record<string, unknown>) => boolean;
}

export interface PiDcpFixtureState {
  blocks: PiDcpBlock[];
  /** Tool call ids whose result pi-dcp deduplicates (content replaced). */
  dedupedToolCallIds: Set<string>;
  /** Session entries the fixture appended, mirroring `pi-dcp:block`. */
  entries: unknown[];
  /** Append an alias to the last text block of every active message. */
  aliases: boolean;
}

export function piDcpState(): PiDcpFixtureState {
  return { blocks: [], dedupedToolCallIds: new Set(), entries: [], aliases: true };
}

const DEDUPED_TEXT = "[DCP deduped: identical call superseded by later output]";

function blockHeader(block: PiDcpBlock): string {
  return `[DCP Block #${block.alias} | depth:0 | priority:3 | covers 1 msgs | ${block.title}]\n${block.summary}`;
}

function appendAlias(message: Record<string, unknown>, alias: string): Record<string, unknown> {
  const content = message.content;
  if (typeof content === "string") return { ...message, content: `${content}\n@${alias}@` };
  if (!Array.isArray(content)) return message;
  const blocks = [...content] as Array<Record<string, unknown>>;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block && block.type === "text" && typeof block.text === "string") {
      blocks[i] = { ...block, text: `${block.text}\n@${alias}@` };
      return { ...message, content: blocks };
    }
  }
  blocks.push({ type: "text", text: `@${alias}@` });
  return { ...message, content: blocks };
}

export function piDcpFixture(state: PiDcpFixtureState): (pi: unknown) => void {
  /* SAFETY: the harness passes a fake ExtensionAPI whose `on`/`appendEntry`
     signatures match the subset used here; typing it narrowly keeps the static
     `pi-dcp:block` entry readable without importing pi's DOM-heavy types. */
  return (piUnknown: unknown): void => {
    const pi = piUnknown as {
      on(event: string, handler: (event: never, ctx: unknown) => unknown): () => void;
      appendEntry(customType: string, data?: unknown): void;
    };

    pi.on("context", (event: never) => {
      // Persist a `pi-dcp:block` entry for every block the test registered, the
      // way pi-dcp does inside its `compress` tool.
      for (const block of state.blocks) {
        if (state.entries.some((entry) => (entry as { data?: { title?: string } }).data?.title === block.title)) continue;
        const record = {
          version: 1,
          blockId: `blk_${block.alias}`,
          title: block.title,
          summary: block.summary,
          depth: 0,
          children: [],
        };
        state.entries.push({ type: "custom", customType: "pi-dcp:block", data: record });
        pi.appendEntry("pi-dcp:block", record);
      }

      const messages = (event as { messages: Array<Record<string, unknown>> }).messages;
      const emitted = new Set<string>();
      const out: Array<Record<string, unknown>> = [];
      let aliasIndex = 0;

      for (const message of messages) {
        const block = state.blocks.find((candidate) => candidate.covers(message));
        if (block) {
          if (!emitted.has(block.alias)) {
            emitted.add(block.alias);
            out.push({ role: "user", content: blockHeader(block), timestamp: 1 });
          }
          continue;
        }
        aliasIndex += 1;
        const alias = `m${aliasIndex}`;
        let active = message;
        if (message.role === "toolResult") {
          const callId = message.toolCallId as string | undefined;
          if (callId && state.dedupedToolCallIds.has(callId)) {
            active = { ...message, content: [{ type: "text", text: DEDUPED_TEXT }] };
          }
        }
        out.push(state.aliases ? appendAlias(active, alias) : active);
      }

      // Stage 1b: a synthetic block directly above an active user message is
      // merged into it so role alternation stays valid.
      const normalized: Array<Record<string, unknown>> = [];
      for (const message of out) {
        const previous = normalized[normalized.length - 1];
        const previousIsBlock = previous?.role === "user" && typeof previous.content === "string"
          && String(previous.content).startsWith("[DCP Block #");
        if (message.role === "user" && Array.isArray(message.content) && previousIsBlock) {
          normalized[normalized.length - 1] = {
            ...message,
            content: [{ type: "text", text: `${String(previous.content)}\n\n---\n\n` }, ...(message.content as unknown[])],
          };
          continue;
        }
        normalized.push(message);
      }
      return { messages: normalized };
    });

    pi.on("session_compact", () => {
      state.dedupedToolCallIds.clear();
      return undefined;
    });
  };
}

/** Register a compression block; the next `context` pass persists its entry. */
export function compressBlock(state: PiDcpFixtureState, block: PiDcpBlock): void {
  state.blocks.push(block);
}
