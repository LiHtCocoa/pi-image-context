import type { AdapterProbe, ContextManagerAdapter } from "../types.ts";

/**
 * Baseline adapter: there is no other context manager, or we only need to
 * observe. It drops nothing, so the sliding-window plan sees the plain
 * transcript.
 */
export function createBuiltinAdapter(): ContextManagerAdapter {
  return {
    id: "builtin",
    probe(): AdapterProbe {
      return { id: "builtin", enabled: true, droppedSlotPrefixes: [] };
    },
  };
}
