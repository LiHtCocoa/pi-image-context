import { createBuiltinAdapter } from "./builtin.ts";
import { createDcpAdapter } from "./dcp.ts";
import type { ContextManagerAdapter, ImageContextConfig } from "../types.ts";

export type AdapterFactory = () => ContextManagerAdapter;

const REGISTRY: Record<string, AdapterFactory> = {
  // `dcp` is the canonical id (both DCP generations); `pi-dcp` is an accepted
  // alias so a config written against the 1.x package name keeps working.
  dcp: createDcpAdapter,
  "pi-dcp": createDcpAdapter,
  builtin: createBuiltinAdapter,
};

export function knownAdapterIds(): string[] {
  return Object.keys(REGISTRY);
}

/**
 * Build the adapter chain in configured order.
 *
 * `adapterOrder` lists the context managers whose output this plugin sits on.
 * The baseline adapter is always appended last so there is never an empty chain.
 */
export function resolveAdapters(config: ImageContextConfig, warnings: string[]): ContextManagerAdapter[] {
  const adapters: ContextManagerAdapter[] = [];
  const seen = new Set<string>();
  for (const id of config.adapterOrder) {
    const factory = REGISTRY[id];
    if (!factory) {
      warnings.push(`adapterOrder: unknown adapter "${id}" (known: ${knownAdapterIds().join(", ")})`);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    adapters.push(factory());
  }
  if (!seen.has("builtin")) adapters.push(createBuiltinAdapter());
  return adapters;
}
