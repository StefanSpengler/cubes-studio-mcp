/**
 * Large results a playtest sends on its own.
 *
 * Commands to a running playtest travel through plugin settings, which cannot
 * carry megabytes. So the play server POSTs such data to `/upload` on the bridge
 * in base64 chunks, under an id the asking tool made up, and the tool picks it up
 * once its command has answered. Kept in memory only, and only briefly.
 */

/** An engine recording stops at 128 MB. */
const MAX_BYTES = 160 * 1024 * 1024;
const TTL_MS = 120_000;

interface Upload {
  chunks: (Buffer | undefined)[];
  bytes: number;
  at: number;
}

export class UploadStore {
  private readonly uploads = new Map<string, Upload>();

  /** Store one chunk. Returns what is wrong with it, or null. */
  add(body: any): string | null {
    const { id, index, count, data } = body ?? {};
    if (typeof id !== "string" || id === "" || typeof data !== "string") return "id and data must be strings";
    if (!Number.isInteger(count) || count < 1 || count > 1000) return "bad count";
    if (!Number.isInteger(index) || index < 0 || index >= count) return "bad index";
    this.prune();
    const upload = this.uploads.get(id) ?? { chunks: new Array(count).fill(undefined), bytes: 0, at: 0 };
    if (upload.chunks.length !== count) return "count changed";
    const chunk = Buffer.from(data, "base64");
    let total = chunk.length - (upload.chunks[index]?.length ?? 0);
    for (const u of this.uploads.values()) total += u.bytes;
    if (total > MAX_BYTES) return "too large";
    // A resent chunk replaces the first copy.
    upload.bytes += chunk.length - (upload.chunks[index]?.length ?? 0);
    upload.chunks[index] = chunk;
    upload.at = Date.now();
    this.uploads.set(id, upload);
    return null;
  }

  /** The whole upload, once every chunk is in. It is forgotten afterwards. */
  take(id: string): Buffer | null {
    this.prune();
    const upload = this.uploads.get(id);
    if (!upload || upload.chunks.includes(undefined)) return null;
    this.uploads.delete(id);
    return Buffer.concat(upload.chunks as Buffer[]);
  }

  private prune(): void {
    for (const [id, u] of this.uploads) if (Date.now() - u.at > TTL_MS) this.uploads.delete(id);
  }
}
