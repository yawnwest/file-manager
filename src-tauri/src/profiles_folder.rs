//! Menu item "Open Profiles Folder": shows the folder the organizer's profiles are stored in
//! in the system's file browser.

use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime};

pub const MENU_ID: &str = "open_profiles_folder";

/// The profile folder inside the app's config folder. Must match `ProfileStore.dir()` in
/// `src/lib/states/profiles.svelte.ts`.
pub fn profiles_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("profiles")
}

/// Opens the profile folder, creating it first if no profile was saved yet.
pub fn open<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let dir = profiles_dir(&config_dir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    crate::file_browser::open(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_dir_is_inside_the_config_dir() {
        let base = Path::new("config");
        assert_eq!(profiles_dir(base), base.join("profiles"));
    }
}
