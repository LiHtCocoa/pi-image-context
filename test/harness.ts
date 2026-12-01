import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;

export interface ExtensionSpec {
  name: string;
  factory: (pi: unknown) => void | Promise<void>;
}

export interface Payload {
  messages: Array<Record<string, unknown>>;
  /** Per-message canonical hash, used for prefix-stability assertions. */
  hashes: string[];
  /** Canonical serialization of the whole request body. */
  serialized: string;
}

export interface ToolResultInput {
  toolName: string;
  toolCallId: string;
  content: Array<Record<string, unknown>>;
  isError?: boolean;
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, inner]) => [key, sortValue(inner)]));
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function hashOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 16);
}

export interface SimOptions {
  extensions: ExtensionSpec[];
  model?: Record<string, unknown>;
  agentDir?: string;
  sessionDir?: string;
  sessionId?: string;
}

export interface SimDirs {
  agentDir: string;
  sessionDir: string;
}

/** Create isolated agent/session dirs before building extensions that need them. */
export async function makeDirs(): Promise<SimDirs> {
  const root = await mkdtemp(path.join(os.tmpdir(), "imgctx-"));
  return { agentDir: path.join(root, "agent"), sessionDir: path.join(root, "session") };
}

/**
 * Minimal but faithful stand-in for pi's request pipeline.
 *
 * Fidelity boundary (documented in README): it reproduces the documented
 * dispatch contract — every `context` handler in extension load order, system
 * messages restored around them, then every `context_with_system` handler whose
 * returned messages are sent verbatim — and asserts on the serialized payload.
 * It does not reproduce pi's provider transports or compaction summarizer.
 */
export class SimSession {
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly entries: unknown[] = [];
  readonly notifications: string[] = [];
  readonly statuses = new Map<string, string | undefined>();
  readonly transcript: Array<Record<string, unknown>> = [];
  readonly commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  readonly systemMessage: Record<string, unknown>;
  readonly sessionId: string;
  leafId: string | null = "leaf-1";
  messagesWithImages = 0;
  private readonly handlers: Array<{ name: string; map: Map<string, Handler[]> }> = [];
  private clock = 1;
  private readonly model: Record<string, unknown> | undefined;

  private constructor(agentDir: string, sessionDir: string, options: SimOptions) {
    this.agentDir = agentDir;
    this.sessionDir = sessionDir;
    this.model = options.model;
    this.sessionId = options.sessionId ?? "sim-session-1";
    this.systemMessage = {
      role: "system",
      content: [{ type: "text", text: "You are a test harness agent." }],
    };
    for (const spec of options.extensions) {
      const map = new Map<string, Handler[]>();
      const pi = this.fakePi(map, spec.name);
      this.handlers.push({ name: spec.name, map });
      const result = spec.factory(pi);
      if (result instanceof Promise) throw new Error("async extension factories are not supported by the harness");
    }
  }

  static async create(options: SimOptions): Promise<SimSession> {
    if (options.agentDir && options.sessionDir) {
      return new SimSession(options.agentDir, options.sessionDir, options);
    }
    const { agentDir, sessionDir } = await makeDirs();
    return new SimSession(agentDir, sessionDir, options);
  }

  private fakePi(map: Map<string, Handler[]>, name: string): Record<string, unknown> {
    const on = (event: string, handler: Handler): (() => void) => {
      const list = map.get(event) ?? [];
      list.push(handler);
      map.set(event, list);
      return () => {
        const current = map.get(event) ?? [];
        map.set(event, current.filter((entry) => entry !== handler));
      };
    };
    return {
      on,
      registerCommand: (commandName: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        this.commands.set(commandName, options);
      },
      appendEntry: (customType: string, data?: unknown) => {
        this.entries.push({ type: "custom", customType, data, source: name });
      },
      registerTool: () => undefined,
      getActiveTools: () => [],
      events: { emit: () => undefined, on: () => () => undefined },
    };
  }

  private ctx(): Record<string, unknown> {
    return {
      cwd: process.cwd(),
      hasUI: true,
      mode: "print",
      ui: {
        notify: (message: string) => this.notifications.push(message),
        setStatus: (key: string, value: string | undefined) => this.statuses.set(key, value),
        setWidget: () => undefined,
      },
      sessionManager: {
        getSessionDir: () => this.sessionDir,
        getSessionId: () => this.sessionId,
        getLeafId: () => this.leafId,
        getEntries: () => this.entries,
      },
      isProjectTrusted: () => true,
      isIdle: () => true,
      getContextUsage: () => undefined,
      model: this.model,
      signal: undefined,
      getSystemPrompt: () => "sys",
      shutdown: () => undefined,
    };
  }

  private async dispatch(event: string, payload: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const { map } of this.handlers) {
      for (const handler of map.get(event) ?? []) {
        results.push(await handler(payload, this.ctx()));
      }
    }
    return results;
  }

  async start(): Promise<void> {
    await this.dispatch("session_start", { type: "session_start", reason: "startup" });
  }

  async shutdown(): Promise<void> {
    await this.dispatch("session_shutdown", { type: "session_shutdown" });
  }

  pushUser(text: string): void {
    this.transcript.push({ role: "user", content: [{ type: "text", text }], timestamp: this.clock++ });
  }

  pushAssistant(text: string): void {
    this.transcript.push({ role: "assistant", content: [{ type: "text", text }], timestamp: this.clock++ });
  }

  /** Run the tool_result chain and append the final result to the transcript. */
  async pushToolResult(input: ToolResultInput): Promise<Array<Record<string, unknown>>> {
    const event = {
      type: "tool_result",
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      input: {},
      content: input.content,
      isError: input.isError ?? false,
    };
    let content = input.content;
    for (const { map } of this.handlers) {
      for (const handler of map.get("tool_result") ?? []) {
        const result = (await handler({ ...event, content }, this.ctx())) as
          | { content?: Array<Record<string, unknown>> }
          | undefined;
        if (result?.content) content = result.content;
      }
    }
    this.transcript.push({
      role: "toolResult",
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      content,
      isError: input.isError ?? false,
      timestamp: this.clock++,
    });
    if (content.some((block) => block.type === "image")) this.messagesWithImages += 1;
    return content;
  }

  /**
   * Build the payload for one provider request.
   *
   * `context` handlers see the conversation only and pi restores system
   * messages around them; `context_with_system` handlers then own the full
   * transcript and their output is what goes on the wire.
   */
  async request(): Promise<Payload> {
    let current: Array<Record<string, unknown>> = [this.systemMessage, ...structuredClone(this.transcript)];

    for (const { map } of this.handlers) {
      for (const handler of map.get("context") ?? []) {
        const visible = current.filter((message) => message.role !== "system");
        const snapshot = structuredClone(visible);
        const result = (await handler({ type: "context", messages: visible }, this.ctx())) as
          | { messages?: Array<Record<string, unknown>> }
          | undefined;
        const returned = result?.messages ?? (canonicalJson(visible) === canonicalJson(snapshot) ? undefined : visible);
        if (!returned) continue;
        current = [...current.filter((message) => message.role === "system"), ...returned];
      }
    }

    for (const { map } of this.handlers) {
      for (const handler of map.get("context_with_system") ?? []) {
        const result = (await handler({ type: "context_with_system", messages: current }, this.ctx())) as
          | { messages?: Array<Record<string, unknown>> }
          | undefined;
        if (result?.messages) current = result.messages;
      }
    }

    return {
      messages: current,
      hashes: current.map((message) => hashOf(message)),
      serialized: canonicalJson(current),
    };
  }

  /** Drop the transcript prefix the way pi's compaction does, then notify extensions. */
  async compact(summary: string, keepLast = 2): Promise<void> {
    const kept = this.transcript.slice(-keepLast);
    this.transcript.length = 0;
    this.transcript.push({ role: "user", content: [{ type: "text", text: `[compaction] ${summary}` }], timestamp: this.clock++ });
    this.transcript.push(...kept);
    await this.dispatch("session_compact", { type: "session_compact" });
  }

  async navigateTree(): Promise<void> {
    await this.dispatch("session_tree", { type: "session_tree", oldLeafId: null, newLeafId: "x" });
  }
}

export function imageCount(payload: { messages: ReadonlyArray<unknown> }): number {
  let count = 0;
  for (const message of payload.messages as Array<{ content?: unknown }>) {
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: string }).type === "image") count += 1;
    }
  }
  return count;
}

/** Indices that existed in `previous` and whose bytes changed in `next`. */
export function changedIndices(previous: Payload, next: Payload): number[] {
  const out: number[] = [];
  const length = Math.min(previous.hashes.length, next.hashes.length);
  for (let i = 0; i < length; i++) {
    if (previous.hashes[i] !== next.hashes[i]) out.push(i);
  }
  return out;
}

/** How many messages `next` appends after `previous`. */
export function appendedCount(previous: Payload, next: Payload): number {
  return Math.max(0, next.hashes.length - previous.hashes.length);
}

export function firstDifference(previous: Payload, next: Payload): number {
  const indices = changedIndices(previous, next);
  return indices.length === 0 ? -1 : indices[0]!;
}

export function transcriptsContainBase64(transcript: Array<Record<string, unknown>>): boolean {
  return transcript.some((message) => {
    const content = message.content;
    if (!Array.isArray(content)) return false;
    return content.some((block) => block && typeof block === "object" && (block as { type?: string }).type === "image");
  });
}
