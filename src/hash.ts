import { createHash } from "node:crypto";

export function sha256Hex(input: string | Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(input);
  return hash.digest("hex");
}

export function sha12(sha: string): string {
  return sha.slice(0, 12);
}
