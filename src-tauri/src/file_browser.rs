//! Shows a folder in Finder, Explorer or the desktop's file manager.

use std::path::{Path, PathBuf};
use std::process::Command;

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

/// `path` with the platform's separators: the frontend joins paths with `/`, which Explorer does not
/// understand (it opens the user's Documents folder instead).
fn native_path(path: &str) -> PathBuf {
    Path::new(path).components().collect()
}

/// Opens `dir` in the file browser. Only the start of the file browser counts.
pub fn open(dir: &Path) -> Result<(), String> {
    let mut child = file_browser_command(dir)
        .spawn()
        .map_err(|e| format!("Could not open {}: {e}", dir.display()))?;
    // Explorer reports exit code 1 even on success, so only the start counts; waiting keeps no zombie around
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Opens the folder `path` in the file browser. Refuses anything but a folder, so that a file is never
/// opened (or a program started) with its default app.
#[tauri::command]
pub fn open_folder(path: String) -> Result<(), String> {
    let dir = native_path(&path);
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    open(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn native_path_uses_the_platform_separator() {
        let expected: PathBuf = ["base", "output"].iter().collect();
        assert_eq!(native_path("base/output"), expected);
    }

    #[test]
    fn open_folder_refuses_a_file() {
        // cargo test runs in the package folder
        let result = open_folder("Cargo.toml".to_string());
        assert!(result.unwrap_err().ends_with("is not a folder"));
    }

    #[test]
    fn open_folder_refuses_a_missing_path() {
        assert!(open_folder("no such folder".to_string()).is_err());
    }
}
