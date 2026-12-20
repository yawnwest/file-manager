//! Writes a `tagged-files.txt` per directory listing the entries that carry a macOS Finder tag.
//!
//! Tags are read straight from each entry's extended attribute instead of asking Spotlight: `mdfind`
//! returns nothing (and exits 0) on volumes without a Spotlight index, which is indistinguishable from
//! "no tags" and used to delete every existing list.

use std::fs;
use std::io;
use std::path::Path;

pub const TAGGED_FILES_NAME: &str = "tagged-files.txt";
const USER_TAGS_XATTR: &str = "com.apple.metadata:_kMDItemUserTags";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Summary {
    pub written: usize,
    pub unchanged: usize,
    pub deleted: usize,
}

/// Writes, updates or removes `tagged-files.txt` in `root` and, if `recursive`, in every directory below it.
///
/// Hidden entries are skipped (Spotlight does not index them either) and symlinked directories are not
/// followed. A directory whose entries cannot all be read is left untouched, so a list is never rewritten
/// or deleted based on incomplete information.
pub fn sync(root: &Path, recursive: bool) -> io::Result<Summary> {
    let mut summary = Summary::default();
    sync_dir(root, recursive, true, &mut summary)?;
    Ok(summary)
}

fn sync_dir(dir: &Path, recursive: bool, is_root: bool, summary: &mut Summary) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if is_root => return Err(e),
        Err(_) => return Ok(()),
    };

    let mut tagged = Vec::new();
    let mut subdirs = Vec::new();
    let mut complete = true;
    for entry in entries {
        let Ok(entry) = entry else {
            complete = false;
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == TAGGED_FILES_NAME {
            continue;
        }
        let path = entry.path();
        match has_user_tags(&path) {
            Ok(true) => tagged.push(name),
            Ok(false) => {}
            Err(_) => complete = false,
        }
        // file_type() does not follow symlinks, so a link back to an ancestor cannot cause endless recursion
        if recursive && entry.file_type().is_ok_and(|t| t.is_dir()) {
            subdirs.push(path);
        }
    }

    if complete {
        update_list(dir, tagged, summary)?;
    }
    for subdir in subdirs {
        sync_dir(&subdir, recursive, false, summary)?;
    }
    Ok(())
}

fn update_list(dir: &Path, mut tagged: Vec<String>, summary: &mut Summary) -> io::Result<()> {
    let txt_path = dir.join(TAGGED_FILES_NAME);
    if tagged.is_empty() {
        match fs::remove_file(&txt_path) {
            Ok(()) => summary.deleted += 1,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        return Ok(());
    }

    tagged.sort();
    let content = tagged.join("\n") + "\n";
    if fs::read_to_string(&txt_path).is_ok_and(|existing| existing == content) {
        summary.unchanged += 1;
    } else {
        fs::write(&txt_path, content)?;
        summary.written += 1;
    }
    Ok(())
}

/// Whether the entry at `path` (the link itself for a symlink) has at least one Finder tag.
fn has_user_tags(path: &Path) -> io::Result<bool> {
    let Some(raw) = xattr::get(path, USER_TAGS_XATTR)? else {
        return Ok(false);
    };
    // Finder leaves an empty array behind after the last tag is removed
    let tags: Vec<String> =
        plist::from_bytes(&raw).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    Ok(!tags.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "fm-tagged-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn touch(path: &Path) {
        fs::write(path, b"").unwrap();
    }

    fn tag(path: &Path, tags: &[&str]) {
        let mut raw = Vec::new();
        plist::to_writer_binary(&mut raw, &tags).unwrap();
        xattr::set(path, USER_TAGS_XATTR, &raw).unwrap();
    }

    fn list(dir: &Path) -> Option<String> {
        fs::read_to_string(dir.join(TAGGED_FILES_NAME)).ok()
    }

    #[test]
    fn lists_tagged_files_and_folders_sorted() {
        let tmp = TempDir::new();
        let root = &tmp.0;
        for name in ["c.raf", "a.jpg", "untagged.jpg", "cleared.jpg"] {
            touch(&root.join(name));
        }
        fs::create_dir(root.join("b-folder")).unwrap();
        tag(&root.join("c.raf"), &["Red\n6"]);
        tag(&root.join("a.jpg"), &["Keep"]);
        tag(&root.join("b-folder"), &["Green\n2"]);
        tag(&root.join("cleared.jpg"), &[]);

        let summary = sync(root, false).unwrap();

        assert_eq!(list(root).as_deref(), Some("a.jpg\nb-folder\nc.raf\n"));
        assert_eq!(
            summary,
            Summary {
                written: 1,
                unchanged: 0,
                deleted: 0
            }
        );
    }

    #[test]
    fn reports_unchanged_list() {
        let tmp = TempDir::new();
        touch(&tmp.0.join("a.jpg"));
        tag(&tmp.0.join("a.jpg"), &["Red"]);
        sync(&tmp.0, false).unwrap();

        assert_eq!(
            sync(&tmp.0, false).unwrap(),
            Summary {
                written: 0,
                unchanged: 1,
                deleted: 0
            }
        );
    }

    #[test]
    fn deletes_list_only_where_nothing_is_tagged() {
        let tmp = TempDir::new();
        let root = &tmp.0;
        let sub = root.join("sub");
        fs::create_dir(&sub).unwrap();
        touch(&root.join("a.jpg"));
        tag(&root.join("a.jpg"), &["Red"]);
        fs::write(root.join(TAGGED_FILES_NAME), "a.jpg\n").unwrap();
        fs::write(sub.join(TAGGED_FILES_NAME), "gone.jpg\n").unwrap();

        let summary = sync(root, true).unwrap();

        assert_eq!(list(root).as_deref(), Some("a.jpg\n"));
        assert_eq!(list(&sub), None);
        assert_eq!(
            summary,
            Summary {
                written: 0,
                unchanged: 1,
                deleted: 1
            }
        );
    }

    #[test]
    fn non_recursive_leaves_subdirectories_alone() {
        let tmp = TempDir::new();
        let sub = tmp.0.join("sub");
        fs::create_dir(&sub).unwrap();
        touch(&sub.join("a.jpg"));
        tag(&sub.join("a.jpg"), &["Red"]);
        fs::write(sub.join(TAGGED_FILES_NAME), "old\n").unwrap();

        sync(&tmp.0, false).unwrap();

        assert_eq!(list(&sub).as_deref(), Some("old\n"));
    }

    #[test]
    fn recursive_writes_lists_in_subdirectories() {
        let tmp = TempDir::new();
        let sub = tmp.0.join("2024");
        fs::create_dir(&sub).unwrap();
        touch(&sub.join("img.jpg"));
        tag(&sub.join("img.jpg"), &["Red"]);

        sync(&tmp.0, true).unwrap();

        assert_eq!(list(&sub).as_deref(), Some("img.jpg\n"));
        assert_eq!(list(&tmp.0), None);
    }

    #[test]
    fn skips_hidden_entries() {
        let tmp = TempDir::new();
        let hidden_dir = tmp.0.join(".cache");
        fs::create_dir(&hidden_dir).unwrap();
        touch(&tmp.0.join(".hidden.jpg"));
        tag(&tmp.0.join(".hidden.jpg"), &["Red"]);
        touch(&hidden_dir.join("a.jpg"));
        tag(&hidden_dir.join("a.jpg"), &["Red"]);

        sync(&tmp.0, true).unwrap();

        assert_eq!(list(&tmp.0), None);
        assert_eq!(list(&hidden_dir), None);
    }

    #[test]
    fn does_not_follow_symlinked_directories() {
        let tmp = TempDir::new();
        std::os::unix::fs::symlink(&tmp.0, tmp.0.join("loop")).unwrap();
        touch(&tmp.0.join("a.jpg"));
        tag(&tmp.0.join("a.jpg"), &["Red"]);

        let summary = sync(&tmp.0, true).unwrap();

        assert_eq!(
            summary,
            Summary {
                written: 1,
                unchanged: 0,
                deleted: 0
            }
        );
    }

    #[test]
    fn missing_root_is_an_error() {
        let tmp = TempDir::new();
        assert!(sync(&tmp.0.join("missing"), true).is_err());
    }
}
