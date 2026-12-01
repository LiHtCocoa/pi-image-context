import assert from "node:assert/strict";
import test from "node:test";
import {
  DCP_IMAGE_SUMMARY_CONVENTION,
  DCP_PRUNED_OUTPUT_TEXT,
  detectDcpFlavor,
  isDcpDroppedResult,
} from "../src/adapters/dcp.ts";
import { resolveAdapters } from "../src/adapters/index.ts";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config.ts";
import { findMarkers, formatMarker, parseMarker } from "../src/marker.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

const MARKER = formatMarker(17, "0123456789abcdef");

function toolResult(content: unknown, toolCallId = "call-1"): AgentMessage {
  return { role: "toolResult", toolCallId, content } as unknown as AgentMessage;
}

test("parseMarker tolerates the alias a context manager appends", () => {
  assert.deepEqual(parseMarker(MARKER), { oc: 17, sha12: "0123456789ab" });
  assert.deepEqual(parseMarker(`  ${MARKER}  `), { oc: 17, sha12: "0123456789ab" });
  assert.deepEqual(parseMarker(`${MARKER}\n@m5@`), { oc: 17, sha12: "0123456789ab" }, "pi-dcp alias suffix");
  assert.deepEqual(parseMarker(`${MARKER}\n\n@b12@`), { oc: 17, sha12: "0123456789ab" }, "pi-dcp block alias");
});

test("parseMarker rejects text with prose or several markers", () => {
  assert.equal(parseMarker(`the screenshot was ${MARKER} earlier`), undefined);
  assert.equal(parseMarker(`${MARKER} and ${formatMarker(18, "0123456789ab")}`), undefined);
  assert.equal(parseMarker("no marker here"), undefined);
});

test("findMarkers finds every marker inside a summary, in order", () => {
  const text = `first ${MARKER} then ${formatMarker(3, "fedcba987654")} done`;
  const hits = findMarkers(text);
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.map((hit) => hit.oc), [17, 3]);
  assert.equal(text.slice(hits[0]!.start, hits[0]!.end), MARKER);
  assert.deepEqual(findMarkers("nothing"), []);
});

test("isDcpDroppedResult recognises both DCP generations", () => {
  assert.equal(isDcpDroppedResult(toolResult([{ type: "text", text: DCP_PRUNED_OUTPUT_TEXT }])), true);
  assert.equal(
    isDcpDroppedResult(toolResult([{ type: "text", text: "[DCP deduped: identical call superseded by later output]" }])),
    true,
    "pi-dcp 1.x passive pruning",
  );
  assert.equal(isDcpDroppedResult(toolResult([{ type: "text", text: MARKER }])), false);
  assert.equal(isDcpDroppedResult(toolResult("plain string result")), false);
  assert.equal(isDcpDroppedResult({ role: "user", content: [{ type: "text", text: DCP_PRUNED_OUTPUT_TEXT }] } as unknown as AgentMessage), false);
});

test("detectDcpFlavor reads the branch entries, newest first", () => {
  const legacy = { type: "custom", customType: "pi-dcp-state", data: {} };
  const modern = { type: "custom", customType: "pi-dcp:block", data: {} };
  assert.equal(detectDcpFlavor([legacy]), "legacy");
  assert.equal(detectDcpFlavor([modern]), "pi-dcp");
  assert.equal(detectDcpFlavor([modern, legacy]), "legacy", "the newest entry wins");
  assert.equal(detectDcpFlavor([{ type: "message", role: "user" }]), undefined);
  assert.equal(detectDcpFlavor(undefined), undefined);
});

test("summaryMarkers defaults to revive and validates its values", () => {
  assert.equal(DEFAULT_CONFIG.summaryMarkers, "revive");
  const ok = mergeConfig([{ label: "cfg", raw: { summaryMarkers: "pointer" } }]);
  assert.equal(ok.config.summaryMarkers, "pointer");
  assert.deepEqual(ok.warnings, []);
  const bad = mergeConfig([{ label: "cfg", raw: { summaryMarkers: "sometimes" } }]);
  assert.equal(bad.config.summaryMarkers, "revive");
  assert.ok(bad.warnings.some((warning) => warning.includes("summaryMarkers")));
});

test("the pi-dcp adapter id resolves to the same adapter as dcp", () => {
  const warnings: string[] = [];
  const aliased = resolveAdapters({ ...DEFAULT_CONFIG, adapterOrder: ["pi-dcp"] }, warnings);
  assert.deepEqual(aliased.map((adapter) => adapter.id), ["dcp", "builtin"]);
  assert.deepEqual(warnings, [], "the alias must not warn about an unknown adapter");
});

test("the system hint names the marker convention for compression", () => {
  assert.match(DCP_IMAGE_SUMMARY_CONVENTION, /⟦imgctx oc#17 sha:0123456789ab⟧/);
  assert.match(DCP_IMAGE_SUMMARY_CONVENTION, /compress/);
});
