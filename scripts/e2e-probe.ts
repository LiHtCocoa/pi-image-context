// Live acceptance probe (not part of the plugin).
//
// Dumps a compact digest of the provider payload that actually goes on the wire,
// so an acceptance run can assert on what the model received instead of on
// intermediate hook output. It hooks `before_provider_request`, which pi fires
// after every `context` and `context_with_system` handler.
//
//   pi -e scripts/e2e-probe.ts -p "…"
//
// Output: one JSON line per request at $IMGCTX_E2E_OUT (default ./payload.jsonl).
import { appendFileSync } from "node:fs";

const OUT = process.env.IMGCTX_E2E_OUT ?? "payload.jsonl";
const IMAGE_TYPES = new Set(["image", "image_url", "input_image"]);
const MAX_TEXT = 4000;

interface RawBlock {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
  image_url?: { url?: string };
}

interface RawMessage {
  role?: string;
  content?: unknown;
}

function digestBlock(block: RawBlock): Record<string, unknown> {
  if (block.type === "text") {
    const text = block.text ?? "";
    return { type: "text", chars: text.length, text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text };
  }
  if (block.type === "image") {
    return { type: "image", base64Chars: (block.data ?? "").length, mimeType: block.mimeType };
  }
  if (block.type === "image_url") {
    return { type: "image_url", base64Chars: block.image_url?.url?.length ?? 0 };
  }
  return { type: block.type ?? "unknown" };
}

/** Text of a message in either the block form or the flattened string form. */
function textOf(block: RawBlock): string | undefined {
  return block.type === "text" ? block.text : undefined;
}

export function isImageBlock(block: RawBlock): boolean {
  return typeof block.type === "string" && IMAGE_TYPES.has(block.type);
}

export default function probe(pi: {
  on(event: "before_provider_request", handler: (event: { payload: unknown }) => undefined): void;
}): void {
  let request = 0;
  pi.on("before_provider_request", (event) => {
    request += 1;
    const payload = event.payload as { messages?: RawMessage[]; tools?: unknown[]; model?: string };
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const record = {
      request,
      at: new Date().toISOString(),
      model: payload.model,
      toolCount: Array.isArray(payload.tools) ? payload.tools.length : 0,
      messageCount: messages.length,
      messages: messages.map((message) => {
        const content = message.content;
        if (typeof content === "string") {
          return { role: message.role, content: "string", text: content };
        }
        if (!Array.isArray(content)) return { role: message.role, content: "none" };
        const blocks = (content as RawBlock[]).map(digestBlock);
        const images = (content as RawBlock[]).filter(isImageBlock).length;
        const texts = (content as RawBlock[]).map(textOf).filter((text): text is string => typeof text === "string");
        return { role: message.role, content: blocks, imageCount: images, texts };
      }),
    };
    appendFileSync(OUT, `${JSON.stringify(record)}\n`);
    return undefined;
  });
}
