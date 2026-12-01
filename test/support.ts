import { createImageContextExtension } from "../src/index.ts";
import type { ImageContextDeps } from "../src/index.ts";
import { dcpFixture } from "./fixtures/dcp.ts";
import type { DcpFixtureState } from "./fixtures/dcp.ts";
import { piDcpFixture, piDcpState } from "./fixtures/pi-dcp.ts";
import type { PiDcpFixtureState } from "./fixtures/pi-dcp.ts";
import { pngBase64 } from "./fixtures/png.ts";
import { SimSession } from "./harness.ts";
import type { ExtensionSpec, SimDirs } from "./harness.ts";

/** Deterministic ISO clock: one second per call, so stub text is reproducible. */
export function makeClock(start = "2026-11-07T00:00:00.000Z"): () => string {
  let time = Date.parse(start);
  return () => {
    time += 1000;
    return new Date(time).toISOString();
  };
}

export function imageExtension(deps: ImageContextDeps): ExtensionSpec {
  return {
    name: "image-context",
    factory: (pi: unknown) => createImageContextExtension(pi as never, deps),
  };
}

export function dcpExtension(state: DcpFixtureState): ExtensionSpec {
  return { name: "dcp", factory: (pi: unknown) => dcpFixture(state)(pi) };
}

export function dcpState(): DcpFixtureState {
  return { pruneToolCallIds: new Set(), entries: [] };
}

export function piDcpExtension(state: PiDcpFixtureState): ExtensionSpec {
  return { name: "pi-dcp", factory: (pi: unknown) => piDcpFixture(state)(pi) };
}

let sequence = 0;

/** Emit a `read` tool result carrying a real PNG, the way pi's read tool does. */
export async function readImage(
  sim: SimSession,
  seed: number,
  options: { toolCallId?: string; text?: string } = {},
): Promise<void> {
  sequence += 1;
  const toolCallId = options.toolCallId ?? `call-${seed}-${sequence}`;
  await sim.pushToolResult({
    toolName: "read",
    toolCallId,
    content: [
      { type: "text", text: options.text ?? "Read image file [image/png]" },
      { type: "image", data: pngBase64(seed), mimeType: "image/png" },
    ],
  });
}

/** Find payload message indices whose serialized content mentions a stub for `oc`. */
export function stubIndices(payload: { messages: Array<Record<string, unknown>> }, oc: number): number[] {
  const needle = `[img stub oc#${oc} `;
  const out: number[] = [];
  payload.messages.forEach((message, index) => {
    const content = message.content;
    if (!Array.isArray(content)) return;
    const hit = content.some(
      (block) => block && typeof block === "object" && typeof (block as { text?: string }).text === "string"
        && (block as { text: string }).text.includes(needle),
    );
    if (hit) out.push(index);
  });
  return out;
}

export function markerIndices(payload: { messages: Array<Record<string, unknown>> }, oc: number): number[] {
  const needle = `⟦imgctx oc#${oc} `;
  const out: number[] = [];
  payload.messages.forEach((message, index) => {
    const content = message.content;
    if (!Array.isArray(content)) return;
    const hit = content.some(
      (block) => block && typeof block === "object" && typeof (block as { text?: string }).text === "string"
        && (block as { text: string }).text.includes(needle),
    );
    if (hit) out.push(index);
  });
  return out;
}

export interface NewSimOptions {
  dirs: SimDirs;
  visibleImages?: number;
  ingressPersist?: "placeholder" | "keep";
  order?: "img-first" | "dcp-first";
  withDcp?: boolean;
  deps?: Partial<ImageContextDeps>;
  model?: Record<string, unknown>;
}

/** Build a sim with the image extension and an optional DCP fixture in either load order. */
export async function newSim(options: NewSimOptions): Promise<{ sim: SimSession; dcp: DcpFixtureState }> {
  const dcp = dcpState();
  const now = options.deps?.now ?? makeClock();
  const image = imageExtension({
    agentDir: options.dirs.agentDir,
    now,
    configPatch: {
      visibleImages: options.visibleImages ?? 3,
      ...(options.ingressPersist ? { ingressPersist: options.ingressPersist } : {}),
      ...(options.withDcp === false ? { adapterOrder: [] } : {}),
      ...options.deps?.configPatch,
    },
    ...options.deps,
  });
  const specs = options.withDcp === false ? [image] : [dcpExtension(dcp), image];
  if (options.order === "img-first" && options.withDcp !== false) specs.reverse();
  const sim = await SimSession.create({
    agentDir: options.dirs.agentDir,
    sessionDir: options.dirs.sessionDir,
    extensions: specs,
    model: options.model,
  });
  return { sim, dcp };
}

/**
 * Same sim, but sitting on top of the pi-dcp 1.x fixture instead of the legacy
 * 0.11 one: string-content block summaries and `@mN@` alias injection.
 */
export async function newPiDcpSim(options: Omit<NewSimOptions, "withDcp">): Promise<{
  sim: SimSession;
  piDcp: PiDcpFixtureState;
}> {
  const piDcp = piDcpState();
  const now = options.deps?.now ?? makeClock();
  const image = imageExtension({
    agentDir: options.dirs.agentDir,
    now,
    configPatch: {
      visibleImages: options.visibleImages ?? 3,
      ...(options.ingressPersist ? { ingressPersist: options.ingressPersist } : {}),
      ...options.deps?.configPatch,
    },
    ...options.deps,
  });
  const specs = [piDcpExtension(piDcp), image];
  if (options.order === "img-first") specs.reverse();
  const sim = await SimSession.create({
    agentDir: options.dirs.agentDir,
    sessionDir: options.dirs.sessionDir,
    extensions: specs,
    model: options.model,
  });
  return { sim, piDcp };
}

export function maxOcInPayload(payload: { messages: Array<Record<string, unknown>> }): number {
  let max = 0;
  for (const message of payload.messages) {
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const text = block && typeof block === "object" ? (block as { text?: string }).text : undefined;
      if (typeof text !== "string") continue;
      for (const match of text.matchAll(/oc#(\d+)/g)) max = Math.max(max, Number(match[1]));
    }
  }
  return max;
}

export function textBlocks(payload: { messages: Array<Record<string, unknown>> }): string[] {
  const out: string[] = [];
  for (const message of payload.messages) {
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const text = block && typeof block === "object" ? (block as { text?: string }).text : undefined;
      if (typeof text === "string") out.push(text);
    }
  }
  return out;
}
