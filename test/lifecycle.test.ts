import assert from "node:assert/strict";
import test from "node:test";
import { AssetStore } from "../src/store/assets.ts";
import { changedIndices, imageCount, makeDirs, transcriptsContainBase64 } from "./harness.ts";
import { maxOcInPayload, newSim, readImage, stubIndices } from "./support.ts";

class FailingStore extends AssetStore {
  override async put(): Promise<never> {
    throw new Error("disk full");
  }
}

test("T7: resuming a session reproduces the last payload byte for byte", async () => {
  const dirs = await makeDirs();
  const first = await newSim({ dirs, visibleImages: 2 });
  await first.sim.start();

  for (let i = 1; i <= 5; i++) {
    first.sim.pushUser(`screenshot ${i}`);
    await readImage(first.sim, i);
    first.sim.pushAssistant(`looked at ${i}`);
  }
  const before = await first.sim.request();
  await first.sim.shutdown();

  const resumed = await newSim({ dirs, visibleImages: 2 });
  resumed.sim.transcript.push(...structuredClone(first.sim.transcript));
  await resumed.sim.start();
  const after = await resumed.sim.request();

  assert.deepEqual(after.hashes, before.hashes, "restored session must replay the identical provider payload");
});

test("T7b: a resumed session keeps extending the same frozen stubs", async () => {
  const dirs = await makeDirs();
  const first = await newSim({ dirs, visibleImages: 1 });
  await first.sim.start();

  first.sim.pushUser("a");
  await readImage(first.sim, 1);
  first.sim.pushUser("b");
  await readImage(first.sim, 2);
  const before = await first.sim.request();
  await first.sim.shutdown();

  const resumed = await newSim({ dirs, visibleImages: 1 });
  resumed.sim.transcript.push(...structuredClone(first.sim.transcript));
  await resumed.sim.start();
  const replayed = await resumed.sim.request();
  assert.deepEqual(changedIndices(before, replayed), []);

  resumed.sim.pushUser("c");
  await readImage(resumed.sim, 3);
  const next = await resumed.sim.request();
  const index = stubIndices(before, 1)[0]!;
  assert.equal(next.hashes[index], before.hashes[index], "the already-frozen stub must not be touched after resume");
});

test("T8: an unwritable asset store fails open and never drops an image", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({
    dirs,
    visibleImages: 1,
    deps: { createAssetStore: (root) => new FailingStore(root) },
  });
  await sim.start();

  for (let i = 1; i <= 3; i++) {
    sim.pushUser(`screenshot ${i}`);
    await readImage(sim, i);
  }
  const payload = await sim.request();

  assert.equal(imageCount(payload), 3, "unspillable images stay visible instead of disappearing");
  assert.ok(
    sim.notifications.some((message) => message.includes("failed to spill")),
    "the user is told that spilling failed",
  );
});

test("T9: placeholder ingress keeps base64 out of the transcript while staying re-viewable", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 2, ingressPersist: "placeholder" });
  await sim.start();

  for (let i = 1; i <= 4; i++) {
    sim.pushUser(`screenshot ${i}`);
    await readImage(sim, i);
  }

  assert.equal(transcriptsContainBase64(sim.transcript), false, "the persisted transcript must not hold image bytes");

  const payload = await sim.request();
  assert.equal(imageCount(payload), 2);

  const beforeReread = maxOcInPayload(payload);
  await readImage(sim, 1); // same bytes as the very first screenshot
  const reRead = await sim.request();
  assert.ok(maxOcInPayload(reRead) > beforeReread, "re-reading a stubbed file creates a new occurrence");
  assert.ok(imageCount(reRead) <= 2);
});

test("T10: 20 screenshots cost at most one rewritten message per eviction", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 3 });
  await sim.start();

  let rewrites = 0;
  const payloads = [];
  for (let i = 1; i <= 20; i++) {
    sim.pushUser(`screenshot ${i}`);
    await readImage(sim, i);
    const payload = await sim.request();
    assert.ok(imageCount(payload) <= 3);
    payloads.push(payload);
  }

  for (let t = 1; t < payloads.length; t++) {
    const changed = changedIndices(payloads[t - 1]!, payloads[t]!);
    rewrites += changed.length;
    assert.ok(changed.length <= 1, `turn ${t} rewrote ${changed.length} messages`);
  }

  assert.equal(rewrites, 17, "one rewrite per evicted image, nothing else");
});
