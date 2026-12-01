import assert from "node:assert/strict";
import test from "node:test";
import { computePlan } from "../src/plan.ts";
import { formatMarker, parseMarker } from "../src/marker.ts";
import { dupText, missingAssetText, stubText, formatBytes } from "../src/stub.ts";
import { imageInfo } from "../src/image-info.ts";
import { mergeConfig, DEFAULT_CONFIG } from "../src/config.ts";
import { makePng } from "./fixtures/png.ts";
import type { Asset, Occurrence } from "../src/types.ts";

function asset(overrides: Partial<Asset> = {}): Asset {
  return {
    sha: "a".repeat(64),
    mime: "image/png",
    w: 1080,
    h: 1920,
    bytes: 1_940_000,
    path: "C:\\assets\\aaaa.png",
    createdAt: "2026-11-07T00:12:03.000Z",
    origin: { tool: "read" },
    ...overrides,
  };
}

function occ(oc: number, slot: string, sha = "a".repeat(64)): Occurrence {
  return { oc, sha, slot, state: "live", firstSeenAt: "2026-11-07T00:12:03.000Z" };
}

test("stub text is a pure function of asset + occurrence", () => {
  const a = asset();
  const first = stubText(a, 17);
  const second = stubText(a, 17);
  assert.equal(first, second);
  assert.match(first, /^\[img stub oc#17 sha:aaaaaaaaaaaa 1080x1920 image\/png 1.85MB captured 2026-11-07T00:12:03.000Z\]/);
  assert.ok(first.includes("re-view: read \"C:\\assets\\aaaa.png\""));
});

test("stub text carries no window-relative or clock-dependent fields", () => {
  const text = stubText(asset(), 3);
  for (const forbidden of ["ago", "remaining", "visible", "now", "window", "turn"]) {
    assert.equal(text.toLowerCase().includes(forbidden), false, `stub leaked "${forbidden}"`);
  }
});

test("distinct occurrences never share stub bytes", () => {
  assert.notEqual(stubText(asset(), 1), stubText(asset(), 2));
  assert.notEqual(dupText(asset(), 2, 1), dupText(asset(), 3, 1));
  assert.match(missingAssetText(9, "b".repeat(64)), /bytes unavailable/);
});

test("marker roundtrip", () => {
  const marker = formatMarker(17, "a".repeat(64));
  assert.equal(marker, "⟦imgctx oc#17 sha:aaaaaaaaaaaa⟧");
  assert.deepEqual(parseMarker(marker), { oc: 17, sha12: "a".repeat(12) });
  assert.deepEqual(parseMarker(`  ${marker}  `), { oc: 17, sha12: "a".repeat(12) });
  assert.equal(parseMarker("⟦imgctx oc#0 sha:aaaaaaaaaaaa⟧"), undefined);
  assert.equal(parseMarker("[img stub oc#17 sha:aaaaaaaaaaaa]"), undefined);
});

test("png dimensions and mime detection", () => {
  const info = imageInfo(makePng(3, 7));
  assert.deepEqual(info, { mime: "image/png", w: 7, h: 7 });
  assert.equal(formatBytes(1_940_000), "1.85MB");
  assert.equal(formatBytes(512), "512B");
});

test("plan keeps the newest N in payload order", () => {
  const candidates = [1, 2, 3, 4, 5].map((n) => ({ slot: `s${n}`, occ: occ(n, `s${n}`) }));
  const plan = computePlan({
    candidates,
    visibleImages: 2,
    dedupeIdentical: true,
    respectModelLimit: true,
    modelMaxPerRequest: 10,
  });
  assert.deepEqual(plan.visible.map((p) => p.oc), [4, 5]);
  assert.deepEqual(plan.stubbed.map((s) => s.occ.oc), [1, 2, 3]);
});

test("plan respects the model cap only when configured", () => {
  const candidates = [1, 2, 3].map((n) => ({ slot: `s${n}`, occ: occ(n, `s${n}`) }));
  const capped = computePlan({
    candidates,
    visibleImages: 3,
    dedupeIdentical: false,
    respectModelLimit: true,
    modelMaxPerRequest: 1,
  });
  assert.deepEqual(capped.visible.map((p) => p.oc), [3]);
  const uncapped = computePlan({
    candidates,
    visibleImages: 3,
    dedupeIdentical: false,
    respectModelLimit: false,
    modelMaxPerRequest: 1,
  });
  assert.deepEqual(uncapped.visible.map((p) => p.oc), [1, 2, 3]);
});

test("plan collapses identical bytes to the newest occurrence", () => {
  const candidates = [
    { slot: "s1", occ: occ(1, "s1", "c".repeat(64)) },
    { slot: "s2", occ: occ(2, "s2", "c".repeat(64)) },
    { slot: "s3", occ: occ(3, "s3", "d".repeat(64)) },
  ];
  const plan = computePlan({
    candidates,
    visibleImages: 3,
    dedupeIdentical: true,
    respectModelLimit: true,
  });
  assert.deepEqual(
    plan.visible.map((p) => [p.oc, p.kind]),
    [
      [1, "dup"],
      [2, "image"],
      [3, "image"],
    ],
  );
});

test("visibleImages: 0 stubs everything", () => {
  const candidates = [{ slot: "s1", occ: occ(1, "s1") }];
  const plan = computePlan({ candidates, visibleImages: 0, dedupeIdentical: true, respectModelLimit: true });
  assert.equal(plan.visible.length, 0);
  assert.equal(plan.stubbed.length, 1);
});

test("config merge: project overrides global, unknown keys warn", () => {
  const result = mergeConfig([
    { label: "global", raw: { visibleImages: 5, ingressPersist: "keep" } },
    { label: "project", raw: { visibleImages: 1, bogus: true, sources: { userMessage: false } } },
  ]);
  assert.equal(result.config.visibleImages, 1);
  assert.equal(result.config.ingressPersist, "keep");
  assert.equal(result.config.sources.userMessage, false);
  assert.equal(result.config.sources.toolResult, DEFAULT_CONFIG.sources.toolResult);
  assert.ok(result.warnings.some((warning) => warning.includes("bogus")));
});

test("config merge rejects out-of-range values", () => {
  const result = mergeConfig([{ label: "global", raw: { visibleImages: -1, ingressPersist: "nope" } }]);
  assert.equal(result.config.visibleImages, DEFAULT_CONFIG.visibleImages);
  assert.equal(result.config.ingressPersist, DEFAULT_CONFIG.ingressPersist);
  assert.equal(result.warnings.length, 2);
});
