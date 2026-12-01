// prefix-diff.mjs — 同一会话的两个不同「轮次（leaf）」各自过一遍 image-context 的 egress，
// 逐条比较发出去的字节，报出「第一处不一致」在第几条消息、哪个块、差在哪几个字符上。
//
// 这是前缀缓存（provider prefix cache）的因果检验：cacheRead 若在某个位置起不再增长，
// 这里就应该报出那个位置——说明每次请求在那里被改写。
//
//   node scripts/prefix-diff.mjs "<session.jsonl>" [--visible 3] [--leaves idA,idB]
//
// 不给 --leaves 时自动取「最后两个 assistant 消息 id」当 leaf（即最近两轮）。
// 只读：ledger 写在临时目录，asset store 只读复用 ~/.pi/agent/image-context/assets。

import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSessionContext, parseSessionEntries } from "@earendil-works/pi-coding-agent";

const { applyEgress } = await import("../src/pipeline.ts");
const { AssetStore } = await import("../src/store/assets.ts");
const { LedgerStore } = await import("../src/store/ledger.ts");
const { resolveAdapters } = await import("../src/adapters/index.ts");
const { DEFAULT_CONFIG } = await import("../src/config.ts");

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const argOf = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
};
if (!file) {
    console.error('usage: node scripts/prefix-diff.mjs "<session.jsonl>" [--visible N] [--leaves idA,idB]');
    process.exit(2);
}
const visible = Number(argOf("--visible", "3"));
const agentDir = process.env.PI_AGENT_DIR ?? path.join(process.env.HOME ?? ".", ".pi", "agent");

const entries = parseSessionEntries(readFileSync(file, "utf8"));
const assistantIds = entries.filter((e) => e.type === "message" && e.message?.role === "assistant").map((e) => e.id);

const leavesArg = argOf("--leaves", "");
let leafA;
let leafB;
if (leavesArg) {
    [leafA, leafB] = leavesArg.split(",");
} else {
    leafB = assistantIds.at(-1);
    leafA = assistantIds.at(-2);
}
if (!leafA || !leafB) {
    console.error("找不到两个 assistant leaf id（会话太短？）");
    process.exit(2);
}

const tmp = mkdtempSync(path.join(tmpdir(), "imgctx-prefix-"));
const config = { ...DEFAULT_CONFIG, enabled: true, visibleImages: visible };
const warnings = [];
const adapters = resolveAdapters(config, warnings);

async function dump(leafId) {
    const { messages } = buildSessionContext(entries, leafId);
    const assets = new AssetStore(path.join(agentDir, "image-context", "assets"));
    await assets.init();
    // 同一个 ledger 文件：第二次 dump 就像真实的下一轮，看到已有的 occurrence
    const ledger = await LedgerStore.open(path.join(tmp, "ledger.json"));
    const res = await applyEgress({
        messages,
        ledger,
        assets,
        config,
        adapters,
        now: () => "2026-11-21T00:00:00Z",
    });
    return { messages: res.messages ?? messages, stats: res.stats };
}

const A = await dump(leafA);
const B = await dump(leafB);

const ser = (msgs) => msgs.map((m) => JSON.stringify(m));
const sa = ser(A.messages);
const sb = ser(B.messages);

const bytes = (arr) => arr.reduce((n, s) => n + Buffer.byteLength(s), 0);
console.log(`leaf A ${leafA}  messages=${sa.length} bytes=${(bytes(sa) / 1048576).toFixed(2)}MB stats=${JSON.stringify(A.stats)}`);
console.log(`leaf B ${leafB}  messages=${sb.length} bytes=${(bytes(sb) / 1048576).toFixed(2)}MB stats=${JSON.stringify(B.stats)}`);
if (warnings.length) console.log("warnings:", warnings.join("; "));

// A 的每条应当是 B 的前缀（B 只是在尾部多了新消息）。逐条比。
const n = Math.min(sa.length, sb.length);
let firstDiff = -1;
const diffs = [];
for (let i = 0; i < n; i++) {
    if (sa[i] !== sb[i]) {
        if (firstDiff < 0) firstDiff = i;
        diffs.push(i);
    }
}
console.log(`\n公共长度 ${n}，不一致条数 ${diffs.length}，首个不一致 index=${firstDiff}`);
if (firstDiff >= 0) {
    const role = A.messages[firstDiff]?.role ?? "?";
    const a = sa[firstDiff];
    const b = sb[firstDiff];
    let k = 0;
    while (k < a.length && k < b.length && a[k] === b[k]) k++;
    console.log(`首个不一致消息 index=${firstDiff} role=${role} lenA=${a.length} lenB=${b.length} 首差@${k}`);
    console.log("  A: …" + a.slice(Math.max(0, k - 80), k + 120).replace(/\s+/g, " ") + "…");
    console.log("  B: …" + b.slice(Math.max(0, k - 80), k + 120).replace(/\s+/g, " ") + "…");
    const head = diffs.slice(0, 12).map((i) => `${i}:${A.messages[i]?.role}`);
    console.log("  不一致消息（前 12）:", head.join(", "));
}
// --locate <tokens>：按 chars/3.5 估 token，定位该偏移落在第几条消息，并打印邻域内容
const locIdx = args.indexOf("--locate");
if (locIdx >= 0) {
    const target = Number(args[locIdx + 1]);
    let acc = 0;
    let hit = -1;
    const per = [];
    for (let i = 0; i < B.messages.length; i++) {
        const len = sb[i].length;
        per.push(len);
        if (hit < 0 && acc + len / 3.5 >= target) hit = i;
        acc += len / 3.5;
    }
    console.log(`\n[locate] 估算总 token≈${Math.round(acc)}，目标 ${target} 落在 index=${hit}`);
    for (const i of [hit - 1, hit, hit + 1]) {
        const m = B.messages[i];
        if (!m) continue;
        const txt = sb[i] ?? "";
        console.log(`  --- index=${i} role=${m.role} bytes=${txt.length}`);
        console.log(`      head: ${txt.slice(0, 260).replace(/\s+/g, " ")}`);
        console.log(`      tail: ${txt.slice(-200).replace(/\s+/g, " ")}`);
    }
}
console.log(`\n临时 ledger: ${tmp}`);
