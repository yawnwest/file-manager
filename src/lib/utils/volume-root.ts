/** Mount points of removable and network drives: their direct child is the drive (Linux: one level more). */
const MOUNT_PATTERNS = [
  /^\/Volumes\/[^/]+/, // macOS
  /^\/(?:run\/)?media\/[^/]+\/[^/]+/, // Linux, udisks: /media/<user>/<drive> or /run/media/<user>/<drive>
  /^\/mnt\/[^/]+/, // Linux, mounted by hand
  /^\/\/[^/]+\/[^/]+/, // Windows network share: //server/share
];

/**
 * The root of the drive `path` is on, when that drive can be disconnected: `/Volumes/<name>` on macOS,
 * `/media/<user>/<name>`, `/run/media/<user>/<name>` or `/mnt/<name>` on Linux, a drive letter or network share
 * on Windows. `null` for a path on the system disk, which is always there.
 */
export function volumeRoot(path: string): string | null {
  const p = path.replace(/\\/g, "/");
  const drive = /^([A-Za-z]:)(\/|$)/.exec(p);
  if (drive) return `${drive[1]}/`;
  for (const pattern of MOUNT_PATTERNS) {
    const match = pattern.exec(p);
    if (match) return match[0];
  }
  return null;
}
