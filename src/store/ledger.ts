import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { missingAssetText, stubText } from "../stub.ts";
import type { Asset, Ledger, Occurrence } from "../types.ts";

export function emptyLedger(): Ledger {
  return { version: 1, nextOrdinal: 1, assets: {}, occurrences: [] };
}

function normalize(raw: unknown): Ledger {
  const ledger = emptyLedger();
  if (typeof raw !== "object" || raw === null) return ledger;
  const data = raw as Partial<Ledger>;
  ledger.nextOrdinal = Number.isSafeInteger(data.nextOrdinal) && (data.nextOrdinal ?? 0) > 0 ? data.nextOrdinal! : 1;
  if (data.assets && typeof data.assets === "object") ledger.assets = { ...data.assets };
  if (Array.isArray(data.occurrences)) {
    ledger.occurrences = data.occurrences.filter(
      (o): o is Occurrence =>
        typeof o === "object" &&
        o !== null &&
        Number.isSafeInteger((o as Occurrence).oc) &&
        typeof (o as Occurrence).sha === "string" &&
        typeof (o as Occurrence).slot === "string",
    );
    const maxOc = ledger.occurrences.reduce((max, o) => Math.max(max, o.oc), 0);
    ledger.nextOrdinal = Math.max(ledger.nextOrdinal, maxOc + 1);
  }
  return ledger;
}

/**
 * Per-session ledger: which occurrence owns which transcript slot, and once an
 * occurrence becomes a stub, its frozen text.
 *
 * Persisted as JSON (atomic tmp+rename) instead of a session entry so the file
 * store stays the single source of truth; see docs/design.md §4.
 */
export class LedgerStore {
  readonly file: string;
  data: Ledger;
  private dirty = false;
  private readonly bySlot = new Map<string, Occurrence>();

  constructor(file: string, ledger: Ledger) {
    this.file = file;
    this.data = ledger;
    for (const occ of ledger.occurrences) this.bySlot.set(occ.slot, occ);
  }

  static async open(file: string): Promise<LedgerStore> {
    let ledger = emptyLedger();
    try {
      ledger = normalize(JSON.parse(await readFile(file, "utf8")));
    } catch {
      ledger = emptyLedger();
    }
    return new LedgerStore(file, ledger);
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  /** Mutations that happen outside this class (e.g. orphan retirement). */
  markDirty(): void {
    this.dirty = true;
  }

  asset(sha: string): Asset | undefined {
    return this.data.assets[sha];
  }

  /** Register asset metadata once; later sightings keep the first record (I1). */
  registerAsset(asset: Asset): Asset {
    const existing = this.data.assets[asset.sha];
    if (existing) return existing;
    this.data.assets[asset.sha] = asset;
    this.dirty = true;
    return asset;
  }

  occurrence(slot: string): Occurrence | undefined {
    return this.bySlot.get(slot);
  }

  /** Assign the next ordinal. Ordinals are monotone, never reused (I2). */
  createOccurrence(slot: string, sha: string, at: string): Occurrence {
    const occ: Occurrence = { oc: this.data.nextOrdinal++, sha, slot, state: "live", firstSeenAt: at };
    this.data.occurrences.push(occ);
    this.bySlot.set(slot, occ);
    this.dirty = true;
    return occ;
  }

  /**
   * Freeze the stub for an occurrence. Idempotent: the first call wins, later
   * calls are ignored so stub bytes can never change (I3/I4).
   */
  stub(occ: Occurrence): string {
    if (occ.state === "stub" && occ.stub) return occ.stub;
    if (occ.state === "orphan") return occ.stub ?? "";
    const asset = this.data.assets[occ.sha];
    const text = asset ? stubText(asset, occ.oc) : missingAssetText(occ.oc, occ.sha);
    occ.state = "stub";
    occ.stub = text;
    this.dirty = true;
    return text;
  }

  /** Rebuild the slot index after a fork/restore without touching ordinals. */
  reindex(): void {
    this.bySlot.clear();
    for (const occ of this.data.occurrences) this.bySlot.set(occ.slot, occ);
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.data, null, 2)}\n`);
    await rename(tmp, this.file);
    this.dirty = false;
  }
}
