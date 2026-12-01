import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { changedIndices, firstDifference, imageCount, makeDirs } from "./harness.ts";
import type { Payload } from "./harness.ts";
import { maxOcInPayload, newSim, readImage, stubIndices } from "./support.ts";

function newlyStubbedOcs(previous: Payload, next: Payload, maxOc: number): number[] {
  const out: number[] = [];
  for (let oc = 1; oc <= maxOc; oc++) {
    if (stubIndices(previous, oc).length === 0 && stubIndices(next, oc).length > 0) out.push(oc);
  }
  return out;
}

test("T1: a request never carries more than visibleImages images", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 2 });
  await sim.start();

  const counts: number[] = [];
  for (let i = 1; i <= 6; i++) {
    sim.pushUser(`screenshot ${i}`);
    await readImage(sim, i);
    sim.pushAssistant(`looked at ${i}`);
    const payload = await sim.request();
    counts.push(imageCount(payload));
    assert.ok(imageCount(payload) <= 2, `turn ${i} sent ${imageCount(payload)} images`);
  }
  assert.deepEqual(counts, [1, 2, 2, 2, 2, 2]);
});

test("T2: a stub, once frozen, keeps identical bytes for the rest of the session", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 1 });
  await sim.start();

  const payloads: Payload[] = [];
  for (let i = 1; i <= 12; i++) {
    sim.pushUser(`screenshot ${i}`);
    await readImage(sim, i);
    payloads.push(await sim.request());
  }

  const frozenAt = stubIndices(payloads[1]!, 1);
  assert.equal(frozenAt.length, 1, "oc#1 should be stubbed once the second image arrives");
  const index = frozenAt[0]!;
  const frozenHash = payloads[1]!.hashes[index];

  for (const payload of payloads.slice(1)) {
    assert.equal(payload.hashes[index], frozenHash, `stub oc#1 changed at message ${index}`);
  }
});

test("T3: each request rewrites at most the frontier message, and the frontier never moves backwards", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 2 });
  await sim.start();

  const payloads: Payload[] = [];
  for (let i = 1; i <= 6; i++) {
    sim.pushUser(`screenshot ${i}`);
    await readImage(sim, i);
    payloads.push(await sim.request());
  }

  const frontiers: number[] = [];
  for (let t = 1; t < payloads.length; t++) {
    const previous = payloads[t - 1]!;
    const next = payloads[t]!;
    const maxOc = maxOcInPayload(next);
    const changed = changedIndices(previous, next);

    for (const index of changed) {
      assert.equal(previous.hashes.length > index, true, "changed index must already exist");
    }

    const newly = newlyStubbedOcs(previous, next, maxOc);
    const allowed = new Set(newly.flatMap((oc) => stubIndices(next, oc)));
    for (const index of changed) {
      assert.ok(allowed.has(index), `message ${index} changed but no occurrence was frozen there (turn ${t})`);
    }
    assert.ok(changed.length <= 1, `turn ${t} rewrote ${changed.length} messages`);

    const frontier = firstDifference(previous, next);
    if (frontier >= 0) frontiers.push(frontier);
  }

  assert.deepEqual(frontiers, [...frontiers].sort((a, b) => a - b), `frontier moved backwards: ${frontiers.join(",")}`);
});

test("T3b: a request that adds no image leaves every previous message byte-identical", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 2 });
  await sim.start();

  sim.pushUser("first");
  await readImage(sim, 1);
  const first = await sim.request();

  sim.pushUser("plain turn without an image");
  sim.pushAssistant("nothing to look at");
  const second = await sim.request();

  assert.deepEqual(changedIndices(first, second), []);
  for (let i = 0; i < first.hashes.length; i++) {
    assert.equal(second.hashes[i], first.hashes[i], `message ${i} drifted with no image in flight`);
  }
});

test("T4: payload is byte-identical regardless of extension load order", async () => {
  const dirs = await makeDirs();

  async function run(order: "img-first" | "dcp-first"): Promise<string> {
    await rm(path.join(dirs.agentDir, "image-context"), { recursive: true, force: true });
    await rm(path.join(dirs.sessionDir, "imgctx"), { recursive: true, force: true });
    const { sim } = await newSim({ dirs, visibleImages: 2, order });
    await sim.start();
    for (let i = 1; i <= 4; i++) {
      sim.pushUser(`screenshot ${i}`);
      await readImage(sim, i, { toolCallId: `call-${i}` });
      sim.pushAssistant(`looked at ${i}`);
    }
    const payload = await sim.request();
    await sim.shutdown();
    return payload.serialized;
  }

  const imageFirst = await run("img-first");
  const dcpFirst = await run("dcp-first");
  assert.equal(imageFirst, dcpFirst);
});
