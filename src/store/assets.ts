import path from "node:path";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { sha256Hex } from "../hash.ts";
import { extensionForMime, imageInfo } from "../image-info.ts";
import type { Asset } from "../types.ts";

export interface AssetOrigin {
  tool: string;
  toolCallId?: string;
  sourcePath?: string;
}

/**
 * Global, content-addressed image store.
 *
 * Content addressing gives three things the sliding-window design needs:
 * re-reading the same screenshot costs no new bytes, forks and resumed sessions
 * can recover any marker's payload from the sha alone, and an asset's metadata
 * can never drift (the file is written once).
 */
export class AssetStore {
  readonly root: string;
  private readonly cache = new Map<string, Buffer>();

  constructor(root: string) {
    this.root = root;
  }

  private fileFor(sha: string, mime: string): string {
    return path.join(this.root, `${sha}.${extensionForMime(mime)}`);
  }

  private sidecarFor(sha: string): string {
    return path.join(this.root, `${sha}.json`);
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  /** Build an Asset record without writing (used for already-known shas). */
  metadata(asset: Asset): Asset {
    return asset;
  }

  async put(base64: string, mimeHint: string, origin: AssetOrigin, at: string): Promise<Asset> {
    const bytes = Buffer.from(base64, "base64");
    const sha = sha256Hex(bytes);
    const info = imageInfo(bytes, mimeHint);
    const mime = info.mime === "application/octet-stream" ? mimeHint || info.mime : info.mime;
    const file = this.fileFor(sha, mime);
    const sidecar = this.sidecarFor(sha);

    const existing = await this.readMetadata(sha);
    if (existing) {
      this.cache.set(sha, bytes);
      return existing;
    }

    await mkdir(this.root, { recursive: true });
    await writeFile(file, bytes);
    const asset: Asset = {
      sha,
      mime,
      w: info.w,
      h: info.h,
      bytes: bytes.length,
      path: file,
      createdAt: at,
      origin,
    };
    const tmp = `${sidecar}.tmp`;
    await writeFile(tmp, `${JSON.stringify(asset, null, 2)}\n`);
    await rename(tmp, sidecar);
    this.cache.set(sha, bytes);
    return asset;
  }

  /** Hot path for egress: small synchronous read with a per-process cache. */
  read(sha: string, mime: string): Buffer | undefined {
    const cached = this.cache.get(sha);
    if (cached) return cached;
    try {
      const bytes = readFileSync(this.fileFor(sha, mime));
      this.cache.set(sha, bytes);
      return bytes;
    } catch {
      return undefined;
    }
  }

  base64(sha: string, mime: string): string | undefined {
    return this.read(sha, mime)?.toString("base64");
  }

  async readMetadata(sha: string): Promise<Asset | undefined> {
    try {
      const raw = await readFile(this.sidecarFor(sha), "utf8");
      const parsed = JSON.parse(raw) as Asset;
      if (parsed && parsed.sha === sha) return parsed;
      return undefined;
    } catch {
      return undefined;
    }
  }

  async totalBytes(): Promise<number> {
    const { readdir, stat } = await import("node:fs/promises");
    let total = 0;
    for (const name of await readdir(this.root)) {
      if (!/\.(png|jpg|gif|webp|bin)$/.test(name)) continue;
      try {
        total += (await stat(path.join(this.root, name))).size;
      } catch {
        // ignore races
      }
    }
    return total;
  }
}
