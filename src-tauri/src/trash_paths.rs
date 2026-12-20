//! Moving entries to the Trash.

/// Moves `paths` to the Trash. On macOS, symlinks go through NSFileManager: Finder (the default method, which
/// also offers "Put Back") refuses every symlink, intact or dangling, with error -5000.
pub fn trash_all(paths: Vec<String>) -> Result<(), trash::Error> {
    trash_with(paths, |p| trash::delete_all(p), trash_links)
}

#[cfg(target_os = "macos")]
fn trash_links(paths: &[String]) -> Result<(), trash::Error> {
    use trash::macos::{DeleteMethod, TrashContextExtMacos};
    let mut ctx = trash::TrashContext::default();
    ctx.set_delete_method(DeleteMethod::NsFileManager);
    ctx.delete_all(paths)
}

#[cfg(not(target_os = "macos"))]
fn trash_links(paths: &[String]) -> Result<(), trash::Error> {
    trash::delete_all(paths)
}

/// `finder` trashes regular entries, `links` symlinks (only split on macOS). Both run, even if the first fails;
/// the first error is returned.
fn trash_with(
    paths: Vec<String>,
    finder: impl Fn(&[String]) -> Result<(), trash::Error>,
    links: impl Fn(&[String]) -> Result<(), trash::Error>,
) -> Result<(), trash::Error> {
    if !cfg!(target_os = "macos") {
        return finder(&paths);
    }
    let (symlinks, others): (Vec<String>, Vec<String>) = paths
        .into_iter()
        .partition(|p| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()));
    let others = if others.is_empty() {
        Ok(())
    } else {
        finder(&others)
    };
    let symlinks = if symlinks.is_empty() {
        Ok(())
    } else {
        links(&symlinks)
    };
    others.and(symlinks)
}

// the test creates symlinks, which needs Unix
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::fs;

    #[test]
    fn trashes_symlinks_separately_from_other_entries() {
        let dir = std::env::temp_dir().join(format!("fm-trash-split-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("photo.jpg");
        fs::write(&file, b"x").unwrap();
        let folder = dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let valid = dir.join("valid-link.jpg");
        std::os::unix::fs::symlink(&file, &valid).unwrap();
        let dangling = dir.join("dangling-link.jpg");
        std::os::unix::fs::symlink(dir.join("gone.jpg"), &dangling).unwrap();
        let s = |p: &std::path::Path| p.to_str().unwrap().to_string();

        let finder_got = RefCell::new(Vec::new());
        let links_got = RefCell::new(Vec::new());
        let result = trash_with(
            vec![s(&file), s(&valid), s(&folder), s(&dangling)],
            |p| {
                finder_got.borrow_mut().extend_from_slice(p);
                Ok(())
            },
            |p| {
                links_got.borrow_mut().extend_from_slice(p);
                Ok(())
            },
        );
        let _ = fs::remove_dir_all(&dir);

        assert!(result.is_ok());
        if cfg!(target_os = "macos") {
            // Finder refuses symlinks (error -5000, "you don't have the necessary permission")
            assert_eq!(*finder_got.borrow(), [s(&file), s(&folder)]);
            assert_eq!(*links_got.borrow(), [s(&valid), s(&dangling)]);
        } else {
            assert_eq!(finder_got.borrow().len() + links_got.borrow().len(), 4);
        }
    }
}
