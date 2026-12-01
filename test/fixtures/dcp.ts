import { DCP_PRUNED_OUTPUT_TEXT } from "../../src/adapters/dcp.ts";

export interface DcpFixtureState {
  /** Tool call ids whose results this fixture replaces with DCP's pruned placeholder. */
  pruneToolCallIds: Set<string>;
  /** Session entries this fixture appended, mirroring pi-dcp's `pi-dcp-state`. */
  entries: unknown[];
}

/**
 * Reproduces the parts of pi-dcp 0.11.0 this plugin must interoperate with:
 *
 * - it rewrites the conversation in a `context` handler (never in
 *   `context_with_system`), so our egress always runs after it;
 * - it appends message reference ids to assistant text;
 * - it replaces pruned tool outputs with a fixed, unrecoverable placeholder;
 * - it appends a `pi-dcp-state` custom entry and resets prune state on compaction.
 */
export function dcpFixture(state: DcpFixtureState): (pi: unknown) => void {
  /* SAFETY: the harness passes a fake ExtensionAPI whose `on`/`appendEntry`
     signatures match the subset used here; typing it narrowly keeps the static
     `pi-dcp-state` entry readable without importing pi's DOM-heavy types. */
  return (piUnknown: unknown): void => {
    const pi = piUnknown as {
      on(event: string, handler: (event: never, ctx: unknown) => unknown): () => void;
      appendEntry(customType: string, data?: unknown): void;
    };

    pi.appendEntry("pi-dcp-state", { version: 2, pruneTools: [] });
    state.entries.push({ type: "custom", customType: "pi-dcp-state", data: { version: 2 } });

    pi.on("context", (event: never, _ctx: unknown) => {
      const messages = (event as { messages: Array<Record<string, unknown>> }).messages;
      const out = messages.map((message, index) => {
        if (message.role === "toolResult") {
          const id = message.toolCallId as string | undefined;
          if (id && state.pruneToolCallIds.has(id)) {
            return { ...message, content: [{ type: "text", text: DCP_PRUNED_OUTPUT_TEXT }] };
          }
          return message;
        }
        if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
        const content = (message.content as Array<Record<string, unknown>>).map((block) => {
          if (block.type !== "text" || typeof block.text !== "string") return block;
          if (block.text.includes("@m")) return block;
          return { ...block, text: `${block.text} @m${String(index).padStart(4, "0")}@` };
        });
        return { ...message, content };
      });
      return { messages: out };
    });

    pi.on("session_compact", () => {
      state.pruneToolCallIds.clear();
      return undefined;
    });
  };
}
