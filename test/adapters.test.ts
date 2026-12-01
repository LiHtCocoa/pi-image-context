import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { DCP_PRUNED_OUTPUT_TEXT } from "../src/adapters/dcp.ts";
import { imageCount, makeDirs } from "./harness.ts";
import { maxOcInPayload, newSim, readImage, stubIndices, textBlocks } from "./support.ts";

test("T5: an image DCP pruned is never revived, and compaction keeps ordinals", async () => {
  const dirs = await makeDirs();
  const { sim, dcp } = await newSim({ dirs, visibleImages: 3 });
  await sim.start();

  sim.pushUser("turn 1");
  await readImage(sim, 1, { toolCallId: "call-a" });
  sim.pushUser("turn 2");
  await readImage(sim, 2, { toolCallId: "call-b" });
  sim.pushUser("turn 3");
  await readImage(sim, 3, { toolCallId: "call-c" });

  const full = await sim.request();
  assert.equal(imageCount(full), 3);

  // DCP decides to prune one tool result out of the conversation.
  dcp.pruneToolCallIds.add("call-b");
  const pruned = await sim.request();
  assert.equal(imageCount(pruned), 2, "pruned image must not be rehydrated");
  assert.ok(
    textBlocks(pruned).includes(DCP_PRUNED_OUTPUT_TEXT),
    "DCP's unfreezable placeholder should be what the model sees",
  );

  const beforeCompactionMaxOc = maxOcInPayload(pruned);
  const stubsBefore = stubIndices(pruned, 1);

  await sim.compact("earlier screenshots summarized", 2);
  const afterCompaction = await sim.request();

  assert.ok(imageCount(afterCompaction) <= 3);
  assert.ok(
    maxOcInPayload(afterCompaction) <= beforeCompactionMaxOc,
    "compaction must not renumber occurrences",
  );
  for (const index of stubsBefore) {
    if (index < afterCompaction.hashes.length) {
      assert.match(String(afterCompaction.messages[index]?.content), /\[img stub oc#[12] /);
    }
  }

  // Ordinals continue from the previous maximum, they never restart at 1.
  sim.pushUser("turn 4");
  await readImage(sim, 4, { toolCallId: "call-d" });
  const afterNew = await sim.request();
  assert.ok(
    maxOcInPayload(afterNew) > beforeCompactionMaxOc,
    `new occurrence should continue the sequence (was ${beforeCompactionMaxOc}, now ${maxOcInPayload(afterNew)})`,
  );
});

test("T6: identical bytes are stored once and sent once", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 3 });
  await sim.start();

  sim.pushUser("same screen twice");
  await readImage(sim, 7);
  await readImage(sim, 7);
  const payload = await sim.request();

  assert.equal(imageCount(payload), 1, "duplicate bytes should not be sent twice in one request");
  assert.ok(
    textBlocks(payload).some((text) => text.includes("[img dup oc#1") && text.includes("oc#2")),
    "the duplicate should be an explicit pointer to the visible occurrence",
  );

  const assets = await readdir(path.join(dirs.agentDir, "image-context", "assets"));
  assert.equal(assets.filter((name) => name.endsWith(".png")).length, 1, "one file per distinct sha");
});

test("T6b: dedupe can be turned off, then both occurrences are images", async () => {
  const dirs = await makeDirs();
  const { sim } = await newSim({ dirs, visibleImages: 3, deps: { configPatch: { dedupeIdentical: false } } });
  await sim.start();

  sim.pushUser("same screen twice");
  await readImage(sim, 9);
  await readImage(sim, 9);
  const payload = await sim.request();
  assert.equal(imageCount(payload), 2);
});
