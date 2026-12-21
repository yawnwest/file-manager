//! The app menu: on macOS the default menu adjusted, elsewhere one built from scratch.

#[cfg(target_os = "macos")]
use tauri::Manager;
#[cfg(target_os = "macos")]
use tauri::menu::MenuItemKind;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

/// Builds the menu and sets it as the app's menu.
pub fn install(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let about = crate::about::menu_item(app)?;

    let open_profiles = MenuItem::with_id(
        app,
        crate::profiles_folder::MENU_ID,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fullscreen_label_names_the_state_to_change_to() {
        assert_eq!(fullscreen_label(false), "Enter Full Screen");
        assert_eq!(fullscreen_label(true), "Exit Full Screen");
    }
}
