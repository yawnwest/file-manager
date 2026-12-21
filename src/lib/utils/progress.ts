/** How far an ffmpeg job got, as the backend reports it */
export interface JobProgress {
  /** Seconds of the video written so far */
  processed: number;
  /** Length of the video in seconds; null when ffprobe could not tell */
  total: number | null;
  /** When processing started (`Date.now()`) */
  startedAt: number;
}

/** Below this, the estimate still jumps around too much to be shown */
const MIN_ELAPSED_MS = 5000;

function remaining(seconds: number): string {
  if (seconds < 60) return `${Math.ceil(seconds)} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  const hours = Math.floor(seconds / 3600);
  return `${hours} h ${Math.ceil((seconds - hours * 3600) / 60)} min`;
}

function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const [h, m, sec] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/**
 * The share processed (null when the length is unknown) and a label such as "42 % · ~3 min left". The time left
 * comes from the time taken so far, which is steadier than ffmpeg's momentary speed.
 */
export function describeProgress(progress: JobProgress, now: number): { fraction: number | null; label: string } {
  const { processed, total, startedAt } = progress;
  if (!total || total <= 0) return { fraction: null, label: `${clock(processed)} processed` };
  const fraction = Math.min(Math.max(processed / total, 0), 1);
  const percent = `${Math.floor(fraction * 100)} %`;
  const elapsed = now - startedAt;
  if (elapsed < MIN_ELAPSED_MS || fraction <= 0 || fraction >= 1) return { fraction, label: percent };
  const left = ((elapsed / 1000) * (1 - fraction)) / fraction;
  return { fraction, label: `${percent} · ~${remaining(left)} left` };
}
