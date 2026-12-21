import { homeDir } from "@tauri-apps/api/path";

/** The user's home folder, for `~` in the path fields; `null` until `loadHome()` has read it */
class Home {
  dir: string | null = $state(null);
}

export const home = new Home();

/** Reads the home folder once at start; without it, `~` simply stays unresolved. */
export async function loadHome() {
  try {
    home.dir = await homeDir();
  } catch {
    // no home folder (unusual): paths are used as typed
  }
}
