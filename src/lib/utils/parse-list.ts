export function parseList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parses a comma-separated list of file extensions: lowercased, without a leading dot (".JPG" → "jpg"). */
export function parseExtensionList(value: string): string[] {
  return parseList(value)
    .map((s) => s.replace(/^\.+/, "").toLowerCase())
    .filter(Boolean);
}
