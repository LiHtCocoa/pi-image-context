import assert from "node:assert/strict";
import test from "node:test";
import { compressBlock } from "./fixtures/pi-dcp.ts";
import { imageCount, makeDirs } from "./harness.ts";
import type { Payload } from "./harness.ts";
import { maxOcInPayload, newPiDcpSim, readImage, textBlocks } from "./support.ts";

/** Every text the provider would see, including string-content messages. */
function allText(payload: Payload): string[] {
  const out: string[] = [];
  for (const message of payload.messages) {
    const content = message.content;
    if (typeof content === "string") {
      out.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const text = block && typeof block === "object" ? (block as { text?: string }).text : undefined;
      if (typeof text === "string") out.push(text);
    }
  }
  return out;
}

/** The exact marker text the model was shown for `oc`. */
function markerFor(payload: Payload, oc: number): string {
  const pattern = new RegExp(`⟦imgctx oc#${oc} sha:[0-9a-f]{12}⟧`);
  for (const text of allText(payload)) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  throw new Error(`marker for oc#${oc} not found in payload`);
}

test("T14: pi-dcp's @mN@ alias on the marker block does not hide the image", async () => {
  const dirs = await makeDirs();
  const { sim } = await newPiDcpSim({ dirs, visibleImages: 3 });
  await sim.start();

  sim.pushUser("look at this screen");
  await readImage(sim, 1, { toolCallId: "call-a" });

  const payload = await sim.request();
  assert.equal(imageCount(payload), 1, "the marker must still parse with pi-dcp's alias appended");

  const markerBlock = textBlocks(payload).find((text) => text.includes("⟦imgctx oc#1"));
  assert.ok(markerBlock, "the placeholder marker should stay in the payload");
  assert.match(markerBlock, /@m\d+@$/, "pi-dcp appends its alias to the last text block");
});

test("T15: a marker copied into a pi-dcp block summary is revived (summaryMarkers=revive)", async () => {
  const dirs = await makeDirs();
  const { sim, piDcp } = await newPiDcpSim({ dirs, visibleImages: 5 });
  await sim.start();

  sim.pushUser("turn 1");
  await readImage(sim, 1, { toolCallId: "call-a" });
  sim.pushUser("turn 2");
  await readImage(sim, 2, { toolCallId: "call-b" });

  const before = await sim.request();
  const marker = markerFor(before, 1);
  assert.equal(imageCount(before), 2);

  compressBlock(piDcp, {
    alias: "b1",
    title: "first screen",
    summary: `The first screenshot was ${marker} — layout already analysed.`,
    covers: (message) => message.toolCallId === "call-a",
  });

  const after = await sim.request();
  assert.equal(imageCount(after), 2, "the summary marker should be re-inflated as an image");
  assert.ok(
    allText(after).some((text) => text.includes("[DCP Block #b1")),
    "the block summary must still be what the model reads",
  );
  assert.ok(
    !allText(after).some((text) => text.includes("[img stub oc#1")),
    "a live summary marker is not a stub",
  );
});

test("T16: summaryMarkers=pointer keeps summary images as stubs with a readable path", async () => {
  const dirs = await makeDirs();
  const { sim, piDcp } = await newPiDcpSim({
    dirs,
    visibleImages: 5,
    deps: { configPatch: { summaryMarkers: "pointer" } },
  });
  await sim.start();

  sim.pushUser("turn 1");
  await readImage(sim, 1, { toolCallId: "call-a" });
  sim.pushUser("turn 2");
  await readImage(sim, 2, { toolCallId: "call-b" });

  const marker = markerFor(await sim.request(), 1);
  const sha12 = /sha:([0-9a-f]{12})/.exec(marker)![1]!;
  compressBlock(piDcp, {
    alias: "b1",
    title: "first screen",
    summary: `The first screenshot was ${marker}.`,
    covers: (message) => message.toolCallId === "call-a",
  });

  const after = await sim.request();
  assert.equal(imageCount(after), 1, "pointer mode never re-sends bytes for summary markers");
  // A marker re-shown in a new slot is a new appearance, so it gets its own
  // ordinal; the stub still names the same asset by sha and path.
  const stub = allText(after).find((text) => text.includes("[img stub oc#") && text.includes(`sha:${sha12}`));
  assert.ok(stub, "the summary should carry a frozen stub instead of the bytes");
  assert.match(stub, /file: /, "the stub must keep the on-disk path");
});

test("T17: summaryMarkers=ignore leaves the summary byte-identical", async () => {
  const dirs = await makeDirs();
  const { sim, piDcp } = await newPiDcpSim({
    dirs,
    visibleImages: 5,
    deps: { configPatch: { summaryMarkers: "ignore" } },
  });
  await sim.start();

  sim.pushUser("turn 1");
  await readImage(sim, 1, { toolCallId: "call-a" });
  sim.pushUser("turn 2");
  await readImage(sim, 2, { toolCallId: "call-b" });

  const marker = markerFor(await sim.request(), 1);
  const summary = `The first screenshot was ${marker}.`;
  compressBlock(piDcp, {
    alias: "b1",
    title: "first screen",
    summary,
    covers: (message) => message.toolCallId === "call-a",
  });

  const after = await sim.request();
  assert.equal(imageCount(after), 1);
  assert.ok(
    allText(after).some((text) => text.includes(summary)),
    "ignore mode must not touch a single byte of the summary",
  );
});

test("T18: a tool result pi-dcp deduplicated is never revived", async () => {
  const dirs = await makeDirs();
  const { sim, piDcp } = await newPiDcpSim({ dirs, visibleImages: 3 });
  await sim.start();

  sim.pushUser("turn 1");
  await readImage(sim, 1, { toolCallId: "call-a" });
  sim.pushUser("turn 2");
  await readImage(sim, 2, { toolCallId: "call-b" });
  sim.pushUser("turn 3");
  await readImage(sim, 3, { toolCallId: "call-c" });
  assert.equal(imageCount(await sim.request()), 3);

  piDcp.dedupedToolCallIds.add("call-b");
  const pruned = await sim.request();
  assert.equal(imageCount(pruned), 2, "the deduplicated result must not come back as an image");
  assert.ok(
    allText(pruned).some((text) => text.startsWith("[DCP deduped:")),
    "pi-dcp's own note is what the model sees",
  );
});

test("T19: folding a message out leaves frozen stubs and ordinals untouched", async () => {
  const dirs = await makeDirs();
  const { sim, piDcp } = await newPiDcpSim({ dirs, visibleImages: 2 });
  await sim.start();

  for (let turn = 1; turn <= 4; turn++) {
    sim.pushUser(`turn ${turn}`);
    await readImage(sim, turn, { toolCallId: `call-${turn}` });
  }

  const before = await sim.request();
  assert.equal(imageCount(before), 2);
  const stubsBefore = allText(before).filter((text) => text.includes("[img stub oc#"));
  assert.equal(stubsBefore.length, 2);
  const maxOcBefore = maxOcInPayload(before);

  compressBlock(piDcp, {
    alias: "b1",
    title: "setup chatter",
    summary: "Turns 1-2 were setup; no images were involved in the decisions kept here.",
    covers: (message) => message.role === "user" && String((message.content as Array<{ text?: string }>)[0]?.text).startsWith("turn 1"),
  });

  const after = await sim.request();
  assert.equal(maxOcInPayload(after), maxOcBefore, "folding a message out must not renumber occurrences");
  for (const stub of stubsBefore) {
    assert.ok(allText(after).includes(stub), "frozen stub bytes must survive compression");
  }
});
