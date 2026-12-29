/**
 * Splits a file name into the part before the extension and the extension with its dot, "" if there is none. The dot
 * of a hidden file (`.gitignore`) starts no extension.
 */
export function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { stem: name.slice(0, dot), extension: name.slice(dot) } : { stem: name, extension: "" };
}
