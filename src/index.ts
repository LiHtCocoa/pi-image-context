import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAdapters } from "./adapters/index.ts";
import { loadConfig } from "./config.ts";
import { applyEgress, ingestToolResult } from "./pipeline.ts";
import { AssetStore } from "./store/assets.ts";
import { LedgerStore } from "./store/ledger.ts";
import type { ContextManagerAdapter, ImageContextConfig, OutBlock } from "./types.ts";

export interface EgressTelemetry {
  liveImages: number;
  stubbedTotal: number;
  newlyStubbed: number[];
  inflations: number;
  messageCount: number;
}

export interface ImageContextDeps {
  /** Override the agent dir (tests). Defaults to pi's agent dir. */
  agentDir?: string;
  /** Injectable clock (tests). ISO strings only. */
  now?: () => string;
  /** Config overrides applied on top of the loaded files. */
  configPatch?: Partial<ImageContextConfig>;
  /** Replace the asset store (tests inject failures). */
  createAssetStore?: (root: string) => AssetStore;
  /** Telemetry sink used by the integration tests. */
  onEgress?: (info: EgressTelemetry) => void;
}

interface Runtime {
  config: ImageContextConfig;
  adapters: ContextManagerAdapter[];
  assets: AssetStore;
  ledger: LedgerStore;
  warnings: string[];
}

const SYSTEM_SECTION_KEY = "image-context";

function hasImageBlock(content: readonly OutBlock[]): boolean {
  return content.some((block) => block.type === "image" && typeof block.data === "string");
}

/**
 * Register the image context manager on a pi extension host.
 *
 * Hook placement is the whole ordering story (docs/design.md §3.1):
 * - `tool_result` spills bytes to disk and swaps them for a marker at ingress;
 * - `context_with_system` rehydrates the sliding window. Pi dispatches it after
 *   every `context` handler, so this transform always sees DCP's output.
 */
export function createImageContextExtension(pi: ExtensionAPI, deps: ImageContextDeps = {}): void {
  const now = deps.now ?? (() => new Date().toISOString());
  const warned = new Set<string>();
  let runtime: Runtime | undefined;

  function warn(ctx: ExtensionContext, message: string): void {
    if (warned.has(message)) return;
    warned.add(message);
    if (ctx.hasUI) ctx.ui.notify(`image-context: ${message}`, "warning");
  }

  async function bootstrap(ctx: ExtensionContext): Promise<Runtime> {
    const agentDir = deps.agentDir ?? getAgentDir();
    const loaded = loadConfig({ agentDir, cwd: ctx.cwd, trusted: ctx.isProjectTrusted() });
    const config: ImageContextConfig = { ...loaded.config, ...deps.configPatch };
    const warnings = [...loaded.warnings];
    const adapters = resolveAdapters(config, warnings);
    const storeRoot = path.join(agentDir, "image-context", "assets");
    const assets = deps.createAssetStore ? deps.createAssetStore(storeRoot) : new AssetStore(storeRoot);
    await assets.init();
    // `getSessionDir()` is the cwd-level directory shared by every session in
    // that project, so the ledger must be namespaced by session id: otherwise
    // occurrences, ordinals and stubs from unrelated sessions mix.
    const sessionDir = ctx.sessionManager.getSessionDir();
    const sessionId = ctx.sessionManager.getSessionId() ?? "unknown-session";
    const ledger = await LedgerStore.open(path.join(sessionDir, "imgctx", sessionId, "ledger.json"));
    const next: Runtime = { config, adapters, assets, ledger, warnings };
    runtime = next;
    for (const message of warnings) warn(ctx, message);
    return next;
  }

  pi.on("session_start", async (_event, ctx) => {
    await bootstrap(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    const rt = runtime ?? (await bootstrap(ctx));
    rt.ledger.reindex();
    for (const adapter of rt.adapters) adapter.reconcile?.(rt.ledger.data, []);
  });

  pi.on("session_compact", async (_event, ctx) => {
    const rt = runtime ?? (await bootstrap(ctx));
    // Compaction rebuilds the prefix; occurrence identity and frozen stubs do not change.
    rt.ledger.reindex();
    for (const adapter of rt.adapters) adapter.reconcile?.(rt.ledger.data, []);
    await rt.ledger.save();
  });

  if (deps !== undefined) {
    // keep the reference to suppress "unused" while documenting the hook surface
  }

  pi.on("before_agent_start", async (event) => {
    const rt = runtime;
    if (!rt || !rt.config.enabled || !rt.config.systemHint) return undefined;
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return undefined;
    const text = rt.adapters.map((adapter) => adapter.systemSection?.()).find(Boolean);
    if (!text) return undefined;
    sections[SYSTEM_SECTION_KEY] = text;
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    // Nested results feed the script, not the transcript. Replacing their content
    // invalidates structuredContent; only spill what the parent actually emits.
    if ("parentToolCallId" in event && event.parentToolCallId) return undefined;
    const rt = runtime ?? (await bootstrap(ctx));
    if (!rt.config.enabled || !rt.config.sources.toolResult) return undefined;
    if (!hasImageBlock(event.content)) return undefined;

    const result = await ingestToolResult({
      ledger: rt.ledger,
      assets: rt.assets,
      config: rt.config,
      now,
      input: { toolName: event.toolName, toolCallId: event.toolCallId, content: event.content },
    });

    if (result.errors.length > 0) {
      warn(ctx, `failed to spill image for ${event.toolName}: ${result.errors[0]}`);
    }
    if (result.spooled > 0) await rt.ledger.save();
    if (!result.changed) return undefined;
    return { content: result.content };
  });

  pi.on("context_with_system", async (event, ctx) => {
    const rt = runtime ?? (await bootstrap(ctx));
    if (!rt.config.enabled) return undefined;

    const messages = event.messages;
    // String content matters too: a compression summary is plain text, and a
    // marker the model copied into it lives there (pi-dcp 1.x block summaries).
    if (
      !messages.some((message) => {
        const content = (message as { content?: unknown }).content;
        return Array.isArray(content) || typeof content === "string";
      })
    ) {
      return undefined;
    }

    const modelMaxPerRequest = rt.config.respectModelLimit
      ? ctx.model?.inputLimits?.images?.maxPerRequest
      : undefined;

    const result = await applyEgress({
      messages,
      ledger: rt.ledger,
      assets: rt.assets,
      config: rt.config,
      adapters: rt.adapters,
      now,
      entries: ctx.sessionManager.getEntries(),
      modelMaxPerRequest,
      onPlan: (plan) => {
        deps.onEgress?.({
          liveImages: plan.visible.filter((slot) => slot.kind === "image").length,
          stubbedTotal: plan.stubbed.length,
          newlyStubbed: plan.newlyStubbed,
          inflations: 0,
          messageCount: messages.length,
        });
      },
    });

    if (rt.ledger.isDirty) await rt.ledger.save();
    if (ctx.hasUI && result.stats.liveImages >= 0) {
      const text = `img ${result.stats.liveImages} live / ${result.stats.stubbedTotal} stub`;
      ctx.ui.setStatus("imgctx", result.stats.stubbedTotal > 0 ? text : undefined);
    }
    if (!result.changed) return undefined;
    return { messages: result.messages };
  });

  pi.on("session_shutdown", async () => {
    await runtime?.ledger.save();
  });

  pi.registerCommand("imgctx", {
    description: "Show image context status (visible window, stubbed assets, store size)",
    handler: async (_args, ctx) => {
      const rt = runtime ?? (await bootstrap(ctx));
      const assets = Object.values(rt.ledger.data.assets);
      const occurrences = rt.ledger.data.occurrences;
      const stubs = occurrences.filter((occ) => occ.state === "stub").length;
      const bytes = assets.reduce((sum, asset) => sum + asset.bytes, 0);
      const lines = [
        `visibleImages=${rt.config.visibleImages} ingressPersist=${rt.config.ingressPersist}`,
        `occurrences=${occurrences.length} stubbed=${stubs} assets=${assets.length}`,
        `store=${path.dirname(rt.assets.root)} bytes=${bytes}`,
        `adapters=${rt.adapters.map((adapter) => adapter.id).join(" -> ")}`,
      ];
      if (rt.warnings.length > 0) lines.push(`warnings: ${rt.warnings.join("; ")}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

export default function imageContextExtension(pi: ExtensionAPI): void {
  createImageContextExtension(pi);
}
