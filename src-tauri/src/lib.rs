mod about;
mod ffmpeg_pids;
mod file_browser;
mod file_move;
mod menu;
mod profiles_folder;
mod trash_paths;
mod video_preview;
mod watcher;

#[cfg(target_os = "macos")]
mod tagged_files;

#[tauri::command]
async fn write_tagged_files(dir: String, recursive: bool) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        let summary = tauri::async_runtime::spawn_blocking(move || {
            tagged_files::sync(std::path::Path::new(&dir), recursive)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        Ok(serde_json::json!({
            "written": summary.written,
            "unchanged": summary.unchanged,
            "deleted": summary.deleted,
        }))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (dir, recursive);
        Ok(serde_json::json!({ "written": 0, "unchanged": 0, "deleted": 0 }))
    }
}

/// Moves a file, also to another volume, where a plain rename fails.
#[tauri::command]
async fn move_file(from: String, to: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        file_move::move_file(std::path::Path::new(&from), std::path::Path::new(&to))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

/// Moves a file within its volume and copies it to another volume, keeping the original, as Finder and Explorer do
/// when dragging. Returns "moved" or "copied".
#[tauri::command]
async fn move_or_copy_file(from: String, to: String) -> Result<&'static str, String> {
    let transfer = tauri::async_runtime::spawn_blocking(move || {
        file_move::move_or_copy(std::path::Path::new(&from), std::path::Path::new(&to))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(match transfer {
        file_move::Transfer::Moved => "moved",
        file_move::Transfer::Copied => "copied",
    })
}

/// Async with spawn_blocking: trashing many files takes a while and must not block the main thread.
#[tauri::command]
async fn move_to_trash(paths: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || trash_paths::trash_all(paths))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub fn run() {
    tauri::Builder::default()
        .manage(watcher::Jobs::default())
        .setup(setup)
        .on_menu_event(|app, event| {
            if event.id() == profiles_folder::MENU_ID
                && let Err(message) = profiles_folder::open(app)
            {
                app.dialog()
                    .message(message)
                    .title("Profiles folder")
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        })
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            watcher::check_ffmpeg,
            watcher::new_video_job,
            watcher::process_video,
            watcher::cancel_video,
            watcher::cancel_all_videos,
            watcher::get_video_duration,
            watcher::cut::cut_video,
            video_preview::allow_video_preview,
            file_browser::open_folder,
            write_tagged_files,
            move_file,
            move_or_copy_file,
            move_to_trash
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<watcher::Jobs>().kill_all();
            }
        });
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // before the page loads, so the watcher's first job never runs next to an ffmpeg a killed app left behind
    // (best effort: without a cache folder the app runs as before)
    if let Ok(cache_dir) = app.path().app_cache_dir() {
        let pid_records = ffmpeg_pids::PidRecords::new(cache_dir.join("ffmpeg-pids"));
        pid_records.stop_orphans(&ffmpeg_pids::OsProcesses);
        app.state::<watcher::Jobs>().set_pid_records(pid_records);
    }

    menu::install(app)
}
