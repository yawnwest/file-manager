//! Menu item "Open Profiles Folder": shows the folder the organizer's profiles are stored in
//! in the system's file browser.

use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager, Runtime};

pub const MENU_ID: &str = "open_profiles_folder";

/// The profile folder inside the app's config folder. Must match `ProfileStore.dir()` in
/// `src/lib/states/profiles.svelte.ts`.
pub fn profiles_dir(config_dir: &Path) -> PathBuf {
    config_dir.join("profiles")
}

/// The command that opens `dir` in Finder, Explorer or the desktop's file manager.
fn file_browser_command(dir: &Path) -> Command {
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = Command::new("explorer");
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let mut command = Command::new("xdg-open");
    command.arg(dir);
    command
}

/// Opens the profile folder, creating it first if no profile was saved yet.
pub fn open<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let dir = profiles_dir(&config_dir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    let mut child = file_browser_command(&dir)
        .spawn()
        .map_err(|e| format!("Could not open {}: {e}", dir.display()))?;
    // Explorer reports exit code 1 even on success, so only the start counts; waiting keeps no zombie around
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_dir_is_inside_the_config_dir() {
        let base = Path::new("config");
        assert_eq!(profiles_dir(base), base.join("profiles"));
    }

    #[test]
    fn file_browser_command_opens_the_folder() {
        let dir = Path::new("some dir");
        let command = file_browser_command(dir);
        let expected = if cfg!(target_os = "macos") {
            "open"
        } else if cfg!(target_os = "windows") {
            "explorer"
        } else {
            "xdg-open"
        };
        assert_eq!(command.get_program(), expected);
        assert_eq!(command.get_args().collect::<Vec<_>>(), [dir.as_os_str()]);
    }
}
