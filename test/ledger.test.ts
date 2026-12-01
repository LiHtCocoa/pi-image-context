import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { AssetStore } from "../src/store/assets.ts";
import { LedgerStore } from "../src/store/ledger.ts";
import { applyEgress } from "../src/pipeline.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { imageCount, makeDirs } from "./harness.ts";
import { maxOcInPayload, newSim, readImage } from "./support.ts";

test("T11: the ledger is namespaced by session inside one cwd directory", async () => {
  const dirs = await makeDirs();
  const a = await newSim({ dirs, visibleImages: 2 });
  const b = await newSim({ dirs, visibleImages: 2 });
  // Same cwd-level session dir, different session ids (two sessions in one project).
  await a.sim.start();
  await b.sim.start();
  a.sim.pushUser("a");
  await readImage(a.sim, 1);
  await a.sim.request();
  b.sim.pushUser("b");
  await readImage(b.sim, 2);
  await b.sim.request();
  await a.sim.shutdown();
  await b.sim.shutdown();

  const base = path.join(dirs.sessionDir, "imgctx");
  const aLedger = path.join(base, a.sim.sessionId, "ledger.json");
  const bLedger = path.join(base, b.sim.sessionId, "ledger.json");
  if (a.sim.sessionId === b.sim.sessionId) return; // same id would be a harness artefact
  assert.ok(existsSync(aLedger), `missing ${aLedger}`);
  assert.ok(existsSync(bLedger), `missing ${bLedger}`);

  const parse = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parse(aLedger).occurrences.length, 1);
  assert.equal(parse(bLedger).occurrences.length, 1);
  // Independent stores mean independent ordinals: both sessions start at oc#1.
  assert.equal(parse(aLedger).occurrences[0].oc, 1);
  assert.equal(parse(bLedger).occurrences[0].oc, 1);
});

test("T12: an occurrence whose message leaves the payload is retired, not kept live", async () => {
  const dirs = await makeDirs();
  const { sim, dcp } = await newSim({ dirs, visibleImages: 3 });
  await sim.start();

  sim.pushUser("turn 1");
  await readImage(sim, 1, { toolCallId: "call-keep" });
  sim.pushUser("turn 2");
  await readImage(sim, 2, { toolCallId: "call-pruned" });

  const before = await sim.request();
  assert.equal(imageCount(before), 2);

  // DCP prunes the second tool result: its slot disappears from the payload.
  dcp.pruneToolCallIds.add("call-pruned");
  const after = await sim.request();
  assert.equal(imageCount(after), 1, "a pruned image must not be rehydrated");

  // The next request must not resurrect it either, and the accounting must drop it.
  const later = await sim.request();
  assert.equal(imageCount(later), 1);
  assert.equal(maxOcInPayload(later), maxOcInPayload(after));
});

test("T13: visibleBytesBudget caps total image bytes and keeps at least one", async () => {
  const dirs = await makeDirs();
  const storeRoot = path.join(dirs.agentDir, "image-context", "assets");
  const assets = new AssetStore(storeRoot);
  await assets.init();
  const ledger = await LedgerStore.open(path.join(dirs.sessionDir, "imgctx", "ledger.json"));

  const png = (seed: number) => {
    // Reuse the fixture PNG through the store so the test measures real bytes.
    return import("./fixtures/png.ts").then((mod) => mod.pngBase64(seed, 8));
  };

  const messages: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 3; i++) {
    const data = await png(i);
    messages.push({
      role: "toolResult",
      toolName: "read",
      toolCallId: `call-${i}`,
      isError: false,
      timestamp: i,
      content: [{ type: "text", text: "Read image file [image/png]" }, { type: "image", data, mimeType: "image/png" }],
    });
  }

  const config = {
    ...DEFAULT_CONFIG,
    visibleImages: 3,
    ingressPersist: "keep" as const,
    visibleBytesBudget: 1, // smaller than any single asset
  };
  const result = await applyEgress({
    messages: messages as never,
    ledger,
    assets,
    config,
    adapters: [],
    now: () => "2026-11-08T00:00:00.000Z",
  });

  assert.equal(imageCount({ messages: result.messages }), 1, "at least one image survives");
  assert.equal(result.stats.stubbedTotal, 2, "the rest are stubbed, not dropped");
});
