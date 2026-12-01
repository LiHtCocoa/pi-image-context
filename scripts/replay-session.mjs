// Replay a real pi session through the image-context egress and report exactly
// what would be sent to the provider.
//
//   node scripts/replay-session.mjs "<session.jsonl>" [--visible N] [--leaf <id>]
//
// Read-only: the session ledger is copied to a temp dir, the asset store is used
// as-is (content-addressed reads only).

import { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSessionContext, parseSessionEntries } from "@earendil-works/pi-coding-agent";

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--"));
const visibleArg = args.indexOf("--visible");
const leafArg = args.indexOf("--leaf");
const visible = visibleArg >= 0 ? Number(args[visibleArg + 1]) : 3;
const leafOverride = leafArg >= 0 ? args[leafArg + 1] : undefined;

if (!file) {
  console.error('usage: node scripts/replay-session.mjs "<session.jsonl>" [--visible N] [--leaf <id>]');
  process.exit(2);
}

const agentDir =
  process.env.PI_AGENT_DIR ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".pi", "agent");

const { applyEgress } = await import("../src/pipeline.ts");
const { AssetStore } = await import("../src/store/assets.ts");
const { LedgerStore } = await import("../src/store/ledger.ts");
const { DEFAULT_CONFIG } = await import("../src/config.ts");

const content = readFileSync(file, "utf8");
const entries = parseSessionEntries(content);
const leafId = leafOverride ?? entries.at(-1)?.id;
const { messages } = buildSessionContext(entries, leafId);

const blocksOf = (message) => (Array.isArray(message.content) ? message.content : []);

function survey(list) {
  let images = 0;
  let imageBytes = 0;
  let markers = 0;
  let stubs = 0;
  let dups = 0;
  let missing = 0;
  for (const message of list) {
    for (const block of blocksOf(message)) {
      if (block?.type === "image") {
        images += 1;
        imageBytes += (block.data ?? "").length;
      }
      const text = typeof block?.text === "string" ? block.text : "";
      if (text.includes("⟦imgctx oc#")) markers += 1;
      if (text.includes("[img stub oc#")) stubs += 1;
      if (text.includes("[img dup oc#")) dups += 1;
      if (text.includes("[img missing oc#")) missing += 1;
    }
  }
  return { messages: list.length, images, imageMB: +(imageBytes / 1e6).toFixed(2), markers, stubs, dups, missing };
}

// Work on a copy of the session ledger so the replay can never mutate real state.
const root = mkdtempSync(path.join(tmpdir(), "imgctx-replay-"));
const sessionLedger = (() => {
  const candidate = path.join(path.dirname(file), "imgctx", "ledger.json");
  if (!existsSync(candidate)) return undefined;
  const copy = path.join(root, "ledger.json");
  copyFileSync(candidate, copy);
  return copy;
})();

const assets = new AssetStore(path.join(agentDir, "image-context", "assets"));
await assets.init();
const ledger = await LedgerStore.open(sessionLedger ?? path.join(root, "ledger.json"));

const before = survey(messages);
const result = await applyEgress({
  messages,
  ledger,
  assets,
  config: { ...DEFAULT_CONFIG, visibleImages: visible },
  adapters: [],
  now: () => new Date().toISOString(),
});
const after = survey(result.messages);

console.log("session:      ", path.basename(file));
console.log("leaf:         ", leafId);
console.log("agentDir:     ", agentDir);
console.log("visibleImages:", visible);
console.log("ledger:       ", sessionLedger ?? "(none)");
console.log();
console.log("               messages  images  imageMB  markers  stubs  dups  missing");
for (const [label, row] of [["in ", before], ["out", after]]) {
  console.log(
    `${label}           ${String(row.messages).padStart(8)}  ${String(row.images).padStart(6)}  ${String(row.imageMB).padStart(7)}  ${String(row.markers).padStart(7)}  ${String(row.stubs).padStart(5)}  ${String(row.dups).padStart(4)}  ${String(row.missing).padStart(7)}`,
  );
}
console.log();
console.log("stats:", JSON.stringify(result.stats));

// Which occurrences are live, and where do they sit in the payload?
const live = ledger.data.occurrences.filter((occ) => occ.state === "live");
console.log(`live occurrences: ${live.map((occ) => `${occ.oc}@${occ.slot}`).join(", ") || "(none)"}`);
console.log(`occurrences: ${ledger.data.occurrences.length}, assets: ${Object.keys(ledger.data.assets).length}`);

const perMessage = result.messages
  .map((message, index) => ({ index, role: message.role, blocks: blocksOf(message).length }))
  .filter((row, index) => JSON.stringify(blocksOf(messages[index] ?? {})) !== JSON.stringify(blocksOf(result.messages[index] ?? {})));
console.log(`changed messages: ${perMessage.length}`, perMessage.slice(0, 12));
