include!(concat!(env!("OUT_DIR"), "/dep_licenses.rs"));

mod ffmpeg_pids;
mod file_browser;
mod file_move;
mod profiles_folder;
mod trash_paths;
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
#[cfg(target_os = "macos")]
use tauri::menu::MenuItemKind;
use tauri::menu::{AboutMetadataBuilder, Menu, MenuItem, PredefinedMenuItem};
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

    let product_name = tauri_product_name();
    let authors = env!("CARGO_PKG_AUTHORS")
        .split(':')
        .map(str::to_string)
        .collect::<Vec<_>>()
        .join(", ");

    let version_info = format!(
        "Version {}\n\nRust Dependencies:\n{}\n\nJavaScript Dependencies:\n{}",
        env!("CARGO_PKG_VERSION"),
        cargo_deps().join("\n"),
        npm_deps().join("\n"),
    );

    let icon = app
        .default_window_icon()
        .map(|img| tauri::image::Image::new_owned(img.rgba().to_vec(), img.width(), img.height()));

    let about_label = product_name.as_ref().map(|n| format!("About {n}"));
    let about = PredefinedMenuItem::about(
        app,
        about_label.as_deref(),
        Some(
            AboutMetadataBuilder::new()
                .name(product_name)
                .short_version(Some(env!("CARGO_PKG_VERSION").to_string()))
                .version(Some(version_info))
                .copyright(Some(format!("By {authors}")))
                .icon(icon)
                .build(),
        ),
    )?;

    let open_profiles = MenuItem::with_id(
        app,
        profiles_folder::MENU_ID,
        "Open Profiles Folder",
        true,
        None::<&str>,
    )?;

    // On Windows/Linux: build custom menu without duplicates
    // On macOS: use default menu and update it
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::menu::Submenu;

        let menu = Menu::new(app.handle())?;

        let file_menu = Submenu::new(app.handle(), "File", true)?;
        file_menu.append(&open_profiles)?;
        file_menu.append(&PredefinedMenuItem::separator(app)?)?;
        file_menu.append(&PredefinedMenuItem::quit(app, None)?)?;
        menu.append(&file_menu)?;

        let edit_menu = Submenu::new(app.handle(), "Edit", true)?;
        edit_menu.append(&PredefinedMenuItem::undo(app, None)?)?;
        edit_menu.append(&PredefinedMenuItem::redo(app, None)?)?;
        edit_menu.append(&PredefinedMenuItem::separator(app)?)?;
        edit_menu.append(&PredefinedMenuItem::cut(app, None)?)?;
        edit_menu.append(&PredefinedMenuItem::copy(app, None)?)?;
        edit_menu.append(&PredefinedMenuItem::paste(app, None)?)?;
        menu.append(&edit_menu)?;

        let help_menu = Submenu::new(app.handle(), "Help", true)?;
        help_menu.append(&about)?;
        menu.append(&help_menu)?;

        app.set_menu(menu)?;
    }

    #[cfg(target_os = "macos")]
    {
        let menu = Menu::default(app.handle())?;

        if let Some(MenuItemKind::Submenu(app_submenu)) = menu.items()?.into_iter().next() {
            let items = app_submenu.items()?;
            let about_idx = items.iter().position(|item| {
                matches!(
                    item,
                    MenuItemKind::Predefined(p) if p.text().is_ok_and(|t| t.contains("About"))
                )
            });
            if let Some(idx) = about_idx {
                app_submenu.remove_at(idx)?;
            }
            app_submenu.insert(&about, 0)?;
        }

        if let Some(help) = submenu(&menu, "Help")? {
            menu.remove(&help)?;
        }

        if let Some(file) = submenu(&menu, "File")? {
            file.insert(&open_profiles, 0)?;
            file.insert(&PredefinedMenuItem::separator(app)?, 1)?;
        }

        // Close Window already sits in File (with the same ⌘W), where macOS apps keep it
        if let Some(window_menu) = submenu(&menu, "Window")? {
            let items = window_menu.items()?;
            let close_idx = items.iter().position(|item| {
                matches!(item, MenuItemKind::Predefined(p) if p.text().is_ok_and(|t| t.contains("Close")))
            });
            if let Some(idx) = close_idx {
                window_menu.remove_at(idx)?;
                // drop the separator that stood before it
                if idx > 0
                    && matches!(items.get(idx - 1), Some(MenuItemKind::Predefined(p)) if p.text().is_ok_and(|t| t.is_empty()))
                {
                    window_menu.remove_at(idx - 1)?;
                }
            }
        }

        // macOS names this item after the state the window would change to, not "Toggle Full Screen"
        if let Some(view) = submenu(&menu, "View")? {
            for item in view.items()? {
                view.remove(&item)?;
            }
            let fullscreen = PredefinedMenuItem::fullscreen(app, Some(fullscreen_label(false)))?;
            view.append(&fullscreen)?;
            if let Some(window) = app.get_webview_window("main") {
                let watched = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::Resized(_) = event {
                        let is_fullscreen = watched.is_fullscreen().unwrap_or(false);
                        let _ = fullscreen.set_text(fullscreen_label(is_fullscreen));
                    }
                });
            }
        }

        app.set_menu(menu)?;
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn submenu<R: tauri::Runtime>(
    menu: &Menu<R>,
    title: &str,
) -> tauri::Result<Option<tauri::menu::Submenu<R>>> {
    for item in menu.items()? {
        if let MenuItemKind::Submenu(sub) = item
            && sub.text()? == title
        {
            return Ok(Some(sub));
        }
    }
    Ok(None)
}

/// Label of the View menu's full screen item, as macOS apps word it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn fullscreen_label(is_fullscreen: bool) -> &'static str {
    if is_fullscreen {
        "Exit Full Screen"
    } else {
        "Enter Full Screen"
    }
}

fn tauri_product_name() -> Option<String> {
    let json: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap_or_default();
    json.get("productName")
        .and_then(|v| v.as_str())
        .map(str::to_string)
}

fn attach_licenses(deps: Vec<String>, licenses: &[(&str, &str)]) -> Vec<String> {
    deps.into_iter()
        .map(|dep| {
            let name = dep.split_whitespace().next().unwrap_or("");
            let license = licenses
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, l)| *l)
                .unwrap_or("Unknown");
            format!("{dep} ({license})")
        })
        .collect()
}

fn cargo_deps() -> Vec<String> {
    attach_licenses(
        parse_cargo_deps(include_str!("../Cargo.toml")),
        CARGO_LICENSES,
    )
}

fn npm_deps() -> Vec<String> {
    attach_licenses(
        parse_npm_deps(include_str!("../../package.json")),
        NPM_LICENSES,
    )
}

fn parse_cargo_deps(content: &str) -> Vec<String> {
    let mut in_deps = false;
    let mut deps = Vec::new();
    for line in content.lines() {
        if line.starts_with("[dependencies]") {
            in_deps = true;
            continue;
        }
        if !in_deps {
            continue;
        }
        if line.starts_with('[') {
            break;
        }
        let Some((name, rest)) = line.split_once('=') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() || name.starts_with('#') {
            continue;
        }
        let rest = rest.trim();
        let version = if rest.starts_with('"') {
            rest.trim_matches('"').to_string()
        } else if let Some(pos) = rest.find("version") {
            let after = rest[pos + 7..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
            if let Some(stripped) = after.strip_prefix('"') {
                stripped.split('"').next().unwrap_or("?").to_string()
            } else {
                "?".to_string()
            }
        } else {
            "?".to_string()
        };
        deps.push(format!("{name} {version}"));
    }
    deps
}

fn parse_npm_deps(content: &str) -> Vec<String> {
    let json: serde_json::Value = serde_json::from_str(content).unwrap_or_default();
    json.get("dependencies")
        .and_then(|d| d.as_object())
        .map(|obj| {
            obj.iter()
                .map(|(k, v)| format!("{k} {}", v.as_str().unwrap_or("?")))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fullscreen_label_names_the_state_to_change_to() {
        assert_eq!(fullscreen_label(false), "Enter Full Screen");
        assert_eq!(fullscreen_label(true), "Exit Full Screen");
    }

    // --- parse_cargo_deps ---

    #[test]
    fn cargo_simple_version_string() {
        let toml = "[dependencies]\nserde = \"1.0\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["serde 1.0"]);
    }

    #[test]
    fn cargo_inline_table_version() {
        let toml = "[dependencies]\nserde = { version = \"1.0\", features = [\"derive\"] }\n";
        assert_eq!(parse_cargo_deps(toml), vec!["serde 1.0"]);
    }

    #[test]
    fn cargo_inline_table_no_version() {
        let toml = "[dependencies]\nfoo = { path = \"../foo\" }\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo ?"]);
    }

    #[test]
    fn cargo_multiple_deps() {
        let toml = "[dependencies]\nfoo = \"1.0\"\nbar = \"2.3\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo 1.0", "bar 2.3"]);
    }

    #[test]
    fn cargo_ignores_comment_lines() {
        // comment without '=': skipped by split_once
        let toml = "[dependencies]\n# this is a comment\nfoo = \"1.0\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo 1.0"]);

        // comment with '=': caught by starts_with('#') guard
        let toml = "[dependencies]\n#disabled = \"0.1\"\nfoo = \"1.0\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo 1.0"]);
    }

    #[test]
    fn cargo_ignores_empty_lines() {
        let toml = "[dependencies]\n\nfoo = \"1.0\"\n\nbar = \"2.0\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo 1.0", "bar 2.0"]);
    }

    #[test]
    fn cargo_ignores_empty_name() {
        // line starting with '=' has an empty name after trim
        let toml = "[dependencies]\n= \"1.0\"\nfoo = \"2.0\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo 2.0"]);
    }

    #[test]
    fn cargo_stops_at_next_section() {
        let toml = "[dependencies]\nfoo = \"1.0\"\n[build-dependencies]\nbar = \"2.0\"\n";
        assert_eq!(parse_cargo_deps(toml), vec!["foo 1.0"]);
    }

    #[test]
    fn cargo_no_dependencies_section() {
        let toml = "[package]\nname = \"test\"\n";
        assert!(parse_cargo_deps(toml).is_empty());
    }

    // --- parse_npm_deps ---

    #[test]
    fn npm_basic_dependencies() {
        let json = r#"{"dependencies": {"react": "^18.0.0", "vite": "^5.0.0"}}"#;
        let mut result = parse_npm_deps(json);
        result.sort();
        assert_eq!(result, vec!["react ^18.0.0", "vite ^5.0.0"]);
    }

    #[test]
    fn npm_non_string_value() {
        // nested objects (workspaces etc.) fall back to "?"
        let json = r#"{"dependencies": {"foo": {"version": "1.0"}}}"#;
        assert_eq!(parse_npm_deps(json), vec!["foo ?"]);
    }

    #[test]
    fn npm_no_dependencies_key() {
        let json = r#"{"devDependencies": {"typescript": "^5.0.0"}}"#;
        assert!(parse_npm_deps(json).is_empty());
    }

    #[test]
    fn npm_invalid_json() {
        assert!(parse_npm_deps("not json at all").is_empty());
    }

    #[test]
    fn npm_empty_dependencies() {
        let json = r#"{"dependencies": {}}"#;
        assert!(parse_npm_deps(json).is_empty());
    }
}
