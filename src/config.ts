import path from "node:path";
import { readFileSync } from "node:fs";
import type { ImageContextConfig } from "./types.ts";

export const DEFAULT_CONFIG: ImageContextConfig = {
  enabled: true,
  visibleImages: 3,
  ingressPersist: "placeholder",
  sources: { toolResult: true, userMessage: true },
  dedupeIdentical: true,
  respectModelLimit: true,
  adapterOrder: ["dcp"],
  failOpen: true,
  systemHint: false,
  summaryMarkers: "revive",
  visibleBytesBudget: 0,
};

export interface LoadConfigResult {
  config: ImageContextConfig;
  warnings: string[];
  paths: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function applyRaw(config: ImageContextConfig, raw: unknown, label: string, warnings: string[]): void {
  if (!isRecord(raw)) {
    warnings.push(`${label}: root must be an object`);
    return;
  }
  const known = new Set(Object.keys(DEFAULT_CONFIG));
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) warnings.push(`${label}: unknown key "${key}"`);
  }
  if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
  if (raw.visibleImages !== undefined) {
    const value = raw.visibleImages;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) config.visibleImages = value;
    else warnings.push(`${label}: visibleImages must be an integer >= 0`);
  }
  if (raw.ingressPersist === "placeholder" || raw.ingressPersist === "keep") {
    config.ingressPersist = raw.ingressPersist;
  } else if (raw.ingressPersist !== undefined) {
    warnings.push(`${label}: ingressPersist must be "placeholder" or "keep"`);
  }
  if (isRecord(raw.sources)) {
    if (typeof raw.sources.toolResult === "boolean") config.sources.toolResult = raw.sources.toolResult;
    if (typeof raw.sources.userMessage === "boolean") config.sources.userMessage = raw.sources.userMessage;
  } else if (raw.sources !== undefined) {
    warnings.push(`${label}: sources must be an object`);
  }
  if (typeof raw.dedupeIdentical === "boolean") config.dedupeIdentical = raw.dedupeIdentical;
  if (typeof raw.respectModelLimit === "boolean") config.respectModelLimit = raw.respectModelLimit;
  if (typeof raw.failOpen === "boolean") config.failOpen = raw.failOpen;
  if (typeof raw.systemHint === "boolean") config.systemHint = raw.systemHint;
  if (raw.summaryMarkers === "revive" || raw.summaryMarkers === "pointer" || raw.summaryMarkers === "ignore") {
    config.summaryMarkers = raw.summaryMarkers;
  } else if (raw.summaryMarkers !== undefined) {
    warnings.push(`${label}: summaryMarkers must be "revive", "pointer" or "ignore"`);
  }
  if (raw.visibleBytesBudget !== undefined) {
    const value = raw.visibleBytesBudget;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) config.visibleBytesBudget = value;
    else warnings.push(`${label}: visibleBytesBudget must be an integer >= 0`);
  }
  if (Array.isArray(raw.adapterOrder)) {
    const order = raw.adapterOrder.filter((id): id is string => typeof id === "string");
    if (order.length !== raw.adapterOrder.length) warnings.push(`${label}: adapterOrder entries must be strings`);
    config.adapterOrder = order;
  } else if (raw.adapterOrder !== undefined) {
    warnings.push(`${label}: adapterOrder must be an array of adapter ids`);
  }
}

/** Merge global then project config over defaults. Project overrides win per key. */
export function mergeConfig(raws: Array<{ label: string; raw: unknown }>): LoadConfigResult {
  const config: ImageContextConfig = {
    ...DEFAULT_CONFIG,
    sources: { ...DEFAULT_CONFIG.sources },
    adapterOrder: [...DEFAULT_CONFIG.adapterOrder],
  };
  const warnings: string[] = [];
  for (const { label, raw } of raws) applyRaw(config, raw, label, warnings);
  return { config, warnings, paths: [] };
}

export function loadConfig(options: { agentDir: string; cwd: string; trusted: boolean }): LoadConfigResult {
  const paths: string[] = [];
  const raws: Array<{ label: string; raw: unknown }> = [];
  const warnings: string[] = [];

  const globalPath = path.join(options.agentDir, "extensions", "image-context.json");
  const projectPath = path.join(options.cwd, ".pi", "image-context.json");

  for (const file of [globalPath, options.trusted ? projectPath : undefined]) {
    if (!file) continue;
    paths.push(file);
    try {
      const text = readFileSync(file, "utf8");
      const parsed: unknown = JSON.parse(text);
      raws.push({ label: file, raw: parsed });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT") warnings.push(`${file}: ${(error as Error).message}`);
    }
  }

  const merged = mergeConfig(raws);
  return { config: merged.config, warnings: [...warnings, ...merged.warnings], paths };
}
