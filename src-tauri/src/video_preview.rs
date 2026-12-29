//! Lets the cutter's player read the chosen video through Tauri's asset protocol.

use std::path::Path;
use tauri::Manager;

/// Allows the page to load the video at `path`. The asset protocol's scope is empty in `tauri.conf.json`, so only
/// videos the user chose are readable, not the whole disk.
#[tauri::command]
pub fn allow_video_preview(path: String, app: tauri::AppHandle) -> Result<(), String> {
    let path = Path::new(&path);
    if !path.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    app.asset_protocol_scope()
        .allow_file(path)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    /// Anything listed here would be readable by the page without the user choosing it.
    #[test]
    fn no_file_is_readable_without_being_chosen() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let scope = &config["app"]["security"]["assetProtocol"]["scope"];
        assert_eq!(scope, &serde_json::json!([]));
    }
}
