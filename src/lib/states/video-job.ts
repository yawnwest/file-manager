import { Channel, invoke } from "@tauri-apps/api/core";
import type { JobProgress } from "../utils/progress";

/**
 * One ffmpeg job in the backend. The backend hands out the ids, so they never repeat while the app runs, not even
 * after a reload of the window, which restarts the frontend while jobs of the previous page may still run.
 */
export class VideoJob {
  private readonly _id = invoke<number>("new_video_job");

  /** Runs `command` (`process_video` or `cut_video`) as this job and reports how far ffmpeg got. */
  async run<T>(command: string, args: Record<string, unknown>, report: (progress: JobProgress) => void): Promise<T> {
    const startedAt = Date.now();
    const onProgress = new Channel<{ processed: number; total: number | null }>();
    onProgress.onmessage = ({ processed, total }) => report({ processed, total, startedAt });
    return await invoke<T>(command, { jobId: await this._id, ...args, onProgress });
  }

  /**
   * Stops the job; `run` then fails with "Cancelled". The backend remembers a cancel that arrives before the command
   * or ffmpeg runs.
   */
  async cancel(): Promise<void> {
    const jobId = await this._id.catch(() => null);
    if (jobId !== null) await invoke("cancel_video", { jobId }).catch(() => {});
  }
}
