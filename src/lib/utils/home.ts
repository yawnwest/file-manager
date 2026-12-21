/**
 * `path` with a leading `~` (alone or followed by `/` or `\`) replaced by the home folder, as a shell does.
 * `~user` is left alone (another user's home is not looked up), and so is everything while `home` is unknown.
 */
export function expandHome(path: string, home: string | null): string {
  if (home === null || !/^~(?:$|[/\\])/.test(path)) return path;
  const rest = path.slice(1);
  return rest ? home.replace(/[/\\]+$/, "") + rest : home;
}
