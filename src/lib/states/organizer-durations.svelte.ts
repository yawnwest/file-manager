import { invoke } from "@tauri-apps/api/core";
import { SvelteMap } from "svelte/reactivity";
import { createLimiter } from "../utils/limit";
import { formatDuration } from "./organizer-rename";

/** The lengths of the listed videos (for `$<length>`), read by ffprobe once per video and scan. */
export class VideoDurations {
  /** Formatted length by entry path; "" when ffprobe could not tell it */
  private _cache = $state(new SvelteMap<string, string>());
  // Both are replaced on every scan; requests still running from a previous folder write into their own (old) cache
  private _requests = new SvelteMap<string, Promise<string>>();
  private _loading = $state(0);
  private _version = $state(0);
  /**
   * Each length is read by an ffprobe process: with hundreds of videos listed, starting them all at once runs
   * into the open-files limit, and those lengths would then be missing.
   */
  private readonly _probeLimit = createLimiter(4);

  /** Whether lengths are being read */
  readonly loading = $derived(this._loading > 0);
  /** Counts up whenever a length of the current scan arrives */
  readonly version = $derived(this._version);

  get cache(): ReadonlyMap<string, string> {
    return this._cache;
  }

  /** Forgets all lengths, for a new scan. */
  reset() {
    this._cache = new SvelteMap();
    this._requests = new SvelteMap();
  }

  /** The length of the video `path` (as listed) at `fullPath`, "" if unknown; read once, then cached. */
  async get(path: string, fullPath: string): Promise<string> {
    const cached = this._cache.get(path);
    if (cached !== undefined) return cached;
    const requests = this._requests;
    const pending = requests.get(path);
    if (pending) return pending;

    const cache = this._cache;
    const promise = (async () => {
      this._loading += 1;
      let formatted = "";
      try {
        const seconds = await this._probeLimit(() => invoke<number>("get_video_duration", { path: fullPath }));
        formatted = formatDuration(seconds);
      } catch {
        // unknown length: renaming with $<length> skips the entry
      } finally {
        this._loading = Math.max(0, this._loading - 1);
        requests.delete(path);
      }
      cache.set(path, formatted);
      if (cache === this._cache) this._version += 1;
      return formatted;
    })();
    requests.set(path, promise);
    return promise;
  }
}
