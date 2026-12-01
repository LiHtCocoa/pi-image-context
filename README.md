# pi-image-context

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Sliding-window image context for [pi](https://github.com/earendil-works/pi): when an image leaves the window it is already on disk, what stays behind is an immutable stub, and the provider prefix cache survives.

Built to sit **on top of** context managers — [`pi-dcp`](https://github.com/LiHtCocoa/pi-dcp) 1.x and its predecessor `@pi-vault/pi-dcp` 0.11 — without fighting them over the message array.

Status: **v0.2.0**, 41 passing tests, plus one live acceptance run against pi 1.7.0 + pi-dcp 1.0.0 (see [Live acceptance](#live-acceptance)).

## Why

A screenshot-driven session (`adb screencap → read png → act → screencap …`) grows the transcript by ~2.5 MB of base64 per turn. In session `01a1b171` that was **64 images / 158 MB of base64, 98.8 % of a 160 MB session file**, and the context manager's only effective lever was compaction: **15 compactions in 151 minutes**, in the middle stretch one every 2–4 minutes. Every compaction re-summarizes the whole prefix (cache reset) and the image pointers are lost, so the model re-screenshots blindly. Full analysis: [`docs/session-analysis-01a1b171.md`](docs/session-analysis-01a1b171.md).

This plugin removes that loop: only `visibleImages` images are ever sent, everything older is a stub with a durable path, and stubs never change bytes.

## How it works

```text
tool_result            →  spill bytes to the content-addressed store, swap the
(ingress)                 base64 block for a marker ⟦imgctx oc#17 sha:…⟧
context_with_system    →  rehydrate the newest N occurrences, freeze everything
(egress)                  older into an immutable stub
```

Hook placement is the ordering contract:

- **`tool_result`** runs before pi stores the result, so the persisted transcript never carries image bytes (`ingressPersist: "placeholder"`).
- **`context_with_system`** runs *after every* `context` handler in pi (`dist/core/extensions/types.d.ts`: "Fired before each LLM call, after every `context` handler has run"). Context managers rewrite messages in `context`, so this transform always executes on their output **regardless of extension load order** — the guarantee that makes a manager an adapter instead of a competitor.

Adapters live in `src/adapters/`: `dcp` reports which tool results a context manager already swallowed so they are never revived, and reconciles the ledger across compaction; `builtin` is the inert baseline. A new context manager means a new adapter plus one entry in `adapterOrder`, never a core change.

## Works with pi-dcp (both generations)

| Manager | Detected by | Handled |
|---|---|---|
| `pi-dcp` 1.x | `pi-dcp:block` custom entry | folds ranges into a **string-content** user message (`[DCP Block #b1 \| depth:0 \| …]`), appends its own `@mN@` alias to the **last text block** of every active message, and can replace a deduplicated tool result with `[DCP deduped: …]` |
| `@pi-vault/pi-dcp` 0.11 | `pi-dcp-state` custom entry | prunes tool output to `[Output removed to save context …]`, injects reference ids |

Three interop details are worth knowing, because all three silently lose images if you get them wrong:

1. **The alias suffix.** A placeholder marker lives in a text block, and pi-dcp appends `\n@m5@` to the last text block of every active message. Marker parsing therefore tolerates a trailing alias (`src/marker.ts`); exact-match parsing would drop the image on every request.
2. **Markers inside summaries.** A compression summary is free text, so a marker can sit mid-sentence. Text blocks are split around every marker instead of requiring the block to be nothing but a marker. `summaryMarkers` decides what happens then (see below).
3. **Swallowed results.** Once a manager replaces a tool result with its own note, that image is unrecoverable *in the payload* (the bytes stay on disk). Such slots are reported as dropped and retired as `orphan`, never revived.

Everything else needs no adapter help: folded-out messages simply disappear from the payload, so their occurrences are retired by the egress pass; a marker re-shown in a new slot is a new appearance and gets its own monotone ordinal.

## Invariants

| ID | Invariant | Enforced by |
|---|---|---|
| I1 | Asset bytes are immutable, keyed by `sha256` of the exact bytes the model saw | `AssetStore.put` writes once |
| I2 | Occurrence ordinals are monotone, never reused or renumbered | `LedgerStore.createOccurrence` |
| I3 | A slot that became a stub never returns as an image | `computePlan` + `LedgerStore.stub` |
| I4 | Stub text is a pure function of (asset, occurrence) — no window index, no "N turns ago", no `now()` | `src/stub.ts` |
| I5 | Egress is idempotent and order-independent | `applyEgress` skips inflated blocks |
| I6 | Between two requests only the frontier message may change | integration tests T2/T3/T10 |

## Install

```bash
pi install git:github.com/LiHtCocoa/pi-image-context
```

Local development (what this repo is used with):

```bash
git clone https://github.com/LiHtCocoa/pi-image-context
cd pi-image-context && npm install
pi install .                 # local package (pi.extensions → ./src/index.ts)
# or load for one run:
pi -e ./src/index.ts
```

Requires pi **1.4.0** or newer (verified on 1.7.0) and Node 24.15+ for the type-stripped sources.

## Configuration

Global `~/.pi/agent/extensions/image-context.json`, project `.pi/image-context.json` (trusted projects only). Project keys override global ones.

```json
{
  "enabled": true,
  "visibleImages": 3,
  "ingressPersist": "placeholder",
  "sources": { "toolResult": true, "userMessage": true },
  "dedupeIdentical": true,
  "respectModelLimit": true,
  "adapterOrder": ["dcp"],
  "summaryMarkers": "revive",
  "failOpen": true,
  "systemHint": false
}
```

- `visibleImages`: how many images stay visible. `0` means "stub everything, read on demand".
- `ingressPersist`: `placeholder` keeps base64 out of the session file; `keep` leaves the historical message untouched and only stubs at request time.
- `respectModelLimit`: clamps the window with the model's `inputLimits.images.maxPerRequest`. Pi itself does not enforce that limit today (`docs/models.md`), so this is the only enforcement point.
- `adapterOrder`: context managers whose output this plugin sits on. `dcp` covers both DCP generations, `pi-dcp` is accepted as an alias; unknown ids warn, `builtin` is always appended.
- `summaryMarkers`: what to do with markers found **inside** a text block (a compression summary) rather than in a block of their own.
  - `revive` (default): treat them like any other occurrence — newest become images again, older become frozen stubs. This is what lets images survive `compress`.
  - `pointer`: never re-send those bytes, always render the frozen stub, so the model keeps a `file:` path to `read` on demand.
  - `ignore`: leave summary text byte-for-byte untouched.
- `systemHint`: opts in to a session-stable system section asking the model to keep `⟦imgctx oc#N …⟧` markers when it compresses.

`/imgctx` prints window size, occurrence/stub counts, store size, and the active adapter chain.

## Storage

```text
<agentDir>/image-context/assets/<sha256>.<ext>   # immutable, content-addressed, shared across sessions
<sessionDir>/imgctx/<sessionId>/ledger.json      # per-session occurrences, states, frozen stubs
```

Stub text:

```text
[img stub oc#17 sha:a1b2c3d4e5f6 1080x1920 image/png 1.85MB captured 2026-11-07T00:12:03Z]
file: …\assets\a1b2c3d4e5f6….png
re-view: read "…\assets\a1b2c3d4e5f6….png"
```

## Tests

```bash
npm test          # 41 tests: unit + payload-level integration
npm run typecheck
```

| Test | Guarantee |
|---|---|
| T1 | never more than `visibleImages` images in one request |
| T2 | a frozen stub keeps identical bytes for the rest of the session |
| T3 / T3b | only the frontier message changes; a turn without a new image changes nothing |
| T4 | payload is byte-identical with `[image-context, dcp]` and `[dcp, image-context]` load order |
| T5 | an image DCP pruned is never revived; compaction keeps ordinals |
| T6 / T6b | identical bytes stored once, sent once; dedupe is configurable |
| T7 / T7b | resume replays the identical payload and keeps extending frozen stubs |
| T8 | an unwritable store fails open, never drops an image |
| T9 | `placeholder` keeps base64 out of the transcript while staying re-viewable |
| T10 | 20 screenshots cost exactly one rewrite per eviction (17 rewrites, ≤ 3 images live) |
| T11 | the ledger is namespaced by session inside one cwd directory |
| T12 | an occurrence whose message leaves the payload is retired, not kept live |
| T13 | `visibleBytesBudget` caps total image bytes and keeps at least one |
| T14 | pi-dcp's `@mN@` alias on the marker block does not hide the image |
| T15 | a marker copied into a pi-dcp block summary is revived (`summaryMarkers: "revive"`) |
| T16 | `summaryMarkers: "pointer"` keeps summary images as stubs with a readable path |
| T17 | `summaryMarkers: "ignore"` leaves the summary byte-identical |
| T18 | a tool result pi-dcp deduplicated is never revived |
| T19 | folding a message out leaves frozen stubs and ordinals untouched |

Plus unit coverage for marker parsing (alias suffix, multiple markers, prose rejection), stub purity, plan selection, config merging, dropped-result detection for both DCP generations, and the `pi-dcp` adapter alias.

Fidelity boundary: the harness reproduces pi's documented dispatch contract (all `context` handlers in load order with system messages restored, then `context_with_system` whose output is sent verbatim) and asserts on the canonical serialization of the request body. It does not reproduce pi's provider transports or its compaction summarizer; `test/fixtures/dcp.ts` and `test/fixtures/pi-dcp.ts` mirror the two DCP generations' observable behaviour (state entries, prune/dedupe placeholders, string-content block summaries, `@mN@` alias injection).

## Live acceptance

Run against a real pi (1.7.0) with the real `pi-dcp` 1.0.0, a real vision model, and three PNG screenshots. `scripts/e2e-probe.ts` hooks `before_provider_request` and records the payload that actually goes on the wire:

```bash
cd /tmp/imgctx-e2e            # a trusted dir with shot1.png shot2.png shot3.png
printf '{"visibleImages":2,"systemHint":true}' > .pi/image-context.json
pi -a -e /path/to/pi-image-context/scripts/e2e-probe.ts -p \
  "read shot1.png, shot2.png, shot3.png one at a time; then call compress once to fold
   the range covering the first two turns into a block titled 'screenshot batch',
   copying every ⟦imgctx …⟧ marker verbatim"
```

Observed (5 provider requests, 3 reads + 1 `compress` of `m1..m5` → `#b1`):

| Check | Result |
|---|---|
| images per request | 1, 2, 2, 1 — never above `visibleImages: 2` |
| session JSONL size | **74 KB**, `base64,` **0×**, `"type":"image"` **0×**, 13 markers persisted |
| pi-dcp block | exactly one `pi-dcp:block` entry; no legacy `pi-dcp-state` |
| alias + marker | tool message text `…⟦imgctx oc#3 sha:ec86edb2cc31⟧\n@m7@` still re-inflated to an image |
| summary marker | the marker the model copied into `#b1` was detected, got a new occurrence and a **frozen stub** with the `file:` path; a second copy deduped into a pointer |
| ledger | `oc#1 → stub`, `oc#2 → orphan` (its result was folded out), `oc#3 → live`, `oc#4 → stub` (summary marker), `oc#5 → live` (dedupe pointer) |

## Known gaps / next

1. Real-session replay at scale (`T10-real`): replay the 64 screenshots of `01a1b171` and assert zero compactions (the analysed session needed 15).
2. `visibleImages` default of 3 is a guess; calibrate from that replay (read accuracy vs. compaction count).
3. User-message images are handled at egress only; an `input`-hook ingress for pasted/`@path` attachments is not implemented.
4. `systemHint` is implemented but off by default; it was only exercised in the acceptance run above, not measured over a long session.
5. Asset GC and cross-session sharing policy (the store is already content-addressed and shared).
