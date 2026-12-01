import type { Occurrence, PlannedSlot } from "./types.ts";

export interface PlanInput {
  /** Candidate occurrences in payload order (already filtered by adapters). */
  candidates: Array<{ slot: string; occ: Occurrence; bytes?: number }>;
  visibleImages: number;
  dedupeIdentical: boolean;
  respectModelLimit: boolean;
  /** Model-side hard cap, e.g. `inputLimits.images.maxPerRequest`. */
  modelMaxPerRequest?: number;
  /** Total asset bytes allowed in the visible set (0 = count only). */
  visibleBytesBudget?: number;
}

export interface PlanResult {
  /** Slots that stay (or become) images, in payload order, plus dedupe placeholders. */
  visible: PlannedSlot[];
  /** Slots that must render a frozen stub. */
  stubbed: Array<{ slot: string; occ: Occurrence }>;
  /** Effective cap actually used. */
  cap: number;
}

/**
 * Decide which occurrences stay visible.
 *
 * Two properties matter and are enforced here rather than at render time:
 * - monotone: a slot in `stubbed` never comes back as an image (I3);
 * - position-bound: the decision depends only on payload order and the cap, so
 *   the same transcript always yields the same plan.
 */
export function computePlan(input: PlanInput): PlanResult {
  const modelCap = input.respectModelLimit && typeof input.modelMaxPerRequest === "number" ? input.modelMaxPerRequest : input.visibleImages;
  const cap = Math.max(0, Math.min(input.visibleImages, modelCap));
  const visibleWindow = cap === 0 ? [] : input.candidates.slice(-cap);

  // Byte budget: a count cap alone lets three 800 KB screenshots through, which
  // is what makes a request both slow and expensive. Drop the oldest until the
  // set fits, always keeping at least one image.
  const budget = input.visibleBytesBudget ?? 0;
  if (budget > 0 && visibleWindow.length > 1) {
    let total = visibleWindow.reduce((sum, candidate) => sum + (candidate.bytes ?? 0), 0);
    while (visibleWindow.length > 1 && total > budget) {
      const dropped = visibleWindow.shift()!;
      total -= dropped.bytes ?? 0;
    }
  }
  const windowSlots = new Set(visibleWindow.map((c) => c.slot));

  const visible: PlannedSlot[] = [];
  if (input.dedupeIdentical) {
    // Newest occurrence of each sha inside the window is the one sent as an image.
    const claimed = new Map<string, number>();
    for (let i = visibleWindow.length - 1; i >= 0; i--) {
      const { slot, occ } = visibleWindow[i]!;
      const visibleOc = claimed.get(occ.sha);
      if (visibleOc !== undefined) {
        visible.push({ slot, oc: occ.oc, kind: "dup", visibleOc });
        continue;
      }
      claimed.set(occ.sha, occ.oc);
      visible.push({ slot, oc: occ.oc, kind: "image" });
    }
    visible.reverse();
  } else {
    for (const { slot, occ } of visibleWindow) visible.push({ slot, oc: occ.oc, kind: "image" });
  }

  const stubbed = input.candidates.filter((c) => !windowSlots.has(c.slot));
  return { visible, stubbed, cap };
}
