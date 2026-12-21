const PARTIAL_SUFFIX = ".fm-part";
/** Suffix the backend's move_file gives a copy across drives until it is complete (`copy_path` in file_move.rs) */
const COPY_SUFFIX = ".fm-copy";

/** Name of the hidden file a dropped video is moved to before it gets its own name in the operation folder. */
export function partialName(name: string): string {
  return `.${name}${PARTIAL_SUFFIX}`;
}

/**
 * What a leftover file of an interrupted move in an operation folder is, judged by its name:
 * - partial: a complete video that only lacks its name (the backend gives a copy the partial name only once it is
 *   complete, and the original may already be gone), so it is to be renamed to `target`
 * - copy: a cut-off copy on its way to the partial file `partial`; the original was not removed yet, so it can go
 */
export function interruptedMove(
  name: string,
): { kind: "partial"; target: string } | { kind: "copy"; partial: string } | null {
  if (name.endsWith(COPY_SUFFIX)) {
    const partial = name.slice(1, -COPY_SUFFIX.length);
    return name.startsWith(".") && interruptedMove(partial)?.kind === "partial" ? { kind: "copy", partial } : null;
  }
  if (!name.startsWith(".") || !name.endsWith(PARTIAL_SUFFIX)) return null;
  const target = name.slice(1, -PARTIAL_SUFFIX.length);
  return target ? { kind: "partial", target } : null;
}
