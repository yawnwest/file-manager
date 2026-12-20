//! Moving files, also across volumes.

use std::fs::{self, File, FileTimes, Metadata};
use std::io;
use std::path::Path;

/// Moves the file `from` to `to`. Within a volume this is a plain rename. Across volumes, where rename fails,
/// the file is copied (with its permissions and timestamps where the target supports them) and the source
/// is removed once the copy is complete. The copy never overwrites an existing target, and the source is kept if anything goes wrong.
pub fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    move_file_with(from, to, |from, to| fs::rename(from, to), copy_metadata)
}

fn move_file_with(
    from: &Path,
    to: &Path,
    rename: impl Fn(&Path, &Path) -> io::Result<()>,
    copy_meta: impl Fn(&File, &Metadata) -> io::Result<()>,
) -> io::Result<()> {
    match rename(from, to) {
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
            copy_new(from, to, copy_meta)?;
            fs::remove_file(from)
        }
        result => result,
    }
}

/// Copies `from` to a new file `to`; removes the partial copy (and only that) on failure.
fn copy_new(
    from: &Path,
    to: &Path,
    copy_meta: impl Fn(&File, &Metadata) -> io::Result<()>,
) -> io::Result<()> {
    let meta = fs::metadata(from)?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "only files can be moved to another volume",
        ));
    }
    let mut src = File::open(from)?;
    let mut dst = File::options().write(true).create_new(true).open(to)?;
    let copied = (|| {
        io::copy(&mut src, &mut dst)?;
        // best effort: some file systems (e.g. exFAT/vfat on Linux) cannot store them, the data still moves
        let _ = copy_meta(&dst, &meta);
        dst.sync_all()?;
        if dst.metadata()?.len() != meta.len() {
            return Err(io::Error::other("copy is incomplete"));
        }
        Ok(())
    })();
    if copied.is_err() {
        drop(dst);
        let _ = fs::remove_file(to);
    }
    copied
}

/// Gives the copy the source's permissions and timestamps.
fn copy_metadata(dst: &File, meta: &Metadata) -> io::Result<()> {
    dst.set_permissions(meta.permissions())?;
    dst.set_times(
        FileTimes::new()
            .set_accessed(meta.accessed()?)
            .set_modified(meta.modified()?),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, SystemTime};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "fm-move-{}-{}",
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

    /// Behaves like rename between two volumes.
    fn cross_device(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::CrossesDevices))
    }

    #[test]
    fn moves_within_a_volume() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();

        move_file(&from, &to).unwrap();

        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"photo");
    }

    #[test]
    fn copies_and_removes_the_source_across_volumes() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();
        let modified = SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
        fs::File::options()
            .write(true)
            .open(&from)
            .unwrap()
            .set_modified(modified)
            .unwrap();

        move_across(&from, &to).unwrap();

        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"photo");
        assert_eq!(fs::metadata(&to).unwrap().modified().unwrap(), modified);
    }

    #[test]
    fn never_overwrites_an_existing_target_across_volumes() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();
        fs::write(&to, b"other").unwrap();

        assert!(move_across(&from, &to).is_err());

        assert_eq!(fs::read(&from).unwrap(), b"photo");
        assert_eq!(fs::read(&to).unwrap(), b"other");
    }

    #[test]
    fn keeps_the_source_when_copying_fails() {
        let tmp = TempDir::new();
        let from = tmp.0.join("a.jpg");
        let to = tmp.0.join("missing-dir").join("a.jpg");
        fs::write(&from, b"photo").unwrap();

        assert!(move_across(&from, &to).is_err());

        assert_eq!(fs::read(&from).unwrap(), b"photo");
    }

    fn move_across(from: &Path, to: &Path) -> io::Result<()> {
        move_file_with(from, to, cross_device, copy_metadata)
    }

    #[test]
    fn moves_to_a_volume_that_cannot_store_permissions_or_times() {
        // e.g. exFAT/vfat on Linux: fchmod fails with EPERM
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();

        move_file_with(&from, &to, cross_device, |_, _| {
            Err(io::Error::from(io::ErrorKind::PermissionDenied))
        })
        .unwrap();

        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"photo");
    }

    #[test]
    fn passes_on_other_errors() {
        let tmp = TempDir::new();
        let err = move_file_with(
            &tmp.0.join("a"),
            &tmp.0.join("b"),
            |_, _| Err(io::Error::from(io::ErrorKind::PermissionDenied)),
            copy_metadata,
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
    }
}
