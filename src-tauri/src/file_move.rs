//! Moving files, also across volumes, and placing them the way a file manager does when dragging.

use std::ffi::OsString;
use std::fs::{self, File, FileTimes, Metadata};
use std::io;
use std::path::{Path, PathBuf};

/// Moves the file `from` to `to`, also to another volume: there it is copied (see `move_or_copy`) and the source
/// is removed once the copy is complete. Never overwrites an existing target across volumes, and the source is
/// kept if anything goes wrong.
pub fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    move_file_with(from, to, |from, to| fs::rename(from, to), copy_metadata)
}

fn move_file_with(
    from: &Path,
    to: &Path,
    rename: impl Fn(&Path, &Path) -> io::Result<()>,
    copy_meta: impl Fn(&File, &File, &Metadata) -> io::Result<()>,
) -> io::Result<()> {
    match move_or_copy_with(from, to, rename, copy_meta)? {
        Transfer::Moved => Ok(()),
        Transfer::Copied => fs::remove_file(from),
    }
}

/// How `move_or_copy` placed the file.
#[derive(Debug, PartialEq)]
pub enum Transfer {
    Moved,
    Copied,
}

/// Puts the file `from` at `to` the way Finder and Explorer do when a file is dragged: within a volume it is
/// moved (a plain rename), onto another volume it is copied and the original stays. The copy keeps permissions,
/// timestamps and, on macOS, extended attributes and creation date where the target supports them; it is written
/// under the name `copy_path(to)` and renamed to `to` once complete, and never overwrites an existing target.
pub fn move_or_copy(from: &Path, to: &Path) -> io::Result<Transfer> {
    move_or_copy_with(from, to, |from, to| fs::rename(from, to), copy_metadata)
}

fn move_or_copy_with(
    from: &Path,
    to: &Path,
    rename: impl Fn(&Path, &Path) -> io::Result<()>,
    copy_meta: impl Fn(&File, &File, &Metadata) -> io::Result<()>,
) -> io::Result<Transfer> {
    match rename(from, to) {
        Ok(()) => Ok(Transfer::Moved),
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
            copy_new(from, to, copy_meta)?;
            Ok(Transfer::Copied)
        }
        Err(e) => Err(e),
    }
}

/// The hidden sibling of `to` a copy is written to; it gets `to`'s name only once complete, so a file under
/// `to` is never cut off, while a leftover copy file (after a crash) is always incomplete.
fn copy_path(to: &Path) -> PathBuf {
    let mut name = OsString::from(".");
    name.push(to.file_name().unwrap_or_default());
    name.push(".fm-copy");
    to.with_file_name(name)
}

/// Copies `from` to a new file `to`, through `copy_path(to)`; removes its copy (and only that) on failure.
fn copy_new(
    from: &Path,
    to: &Path,
    copy_meta: impl Fn(&File, &File, &Metadata) -> io::Result<()>,
) -> io::Result<()> {
    let meta = fs::metadata(from)?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "only files can be moved to another volume",
        ));
    }
    if fs::symlink_metadata(to).is_ok() {
        return Err(io::Error::from(io::ErrorKind::AlreadyExists));
    }
    let copy = copy_path(to);
    let mut src = File::open(from)?;
    let mut dst = File::options().write(true).create_new(true).open(&copy)?;
    let copied = (|| {
        io::copy(&mut src, &mut dst)?;
        // best effort: some file systems (e.g. exFAT/vfat on Linux) cannot store them, the data still moves
        let _ = copy_meta(&src, &dst, &meta);
        dst.sync_all()?;
        if dst.metadata()?.len() != meta.len() {
            return Err(io::Error::other("copy is incomplete"));
        }
        drop(dst);
        // rename would replace a file that turned up under `to` meanwhile
        if fs::symlink_metadata(to).is_ok() {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        fs::rename(&copy, to)
    })();
    if copied.is_err() {
        let _ = fs::remove_file(&copy);
    }
    copied
}

/// Gives the copy the source's permissions and timestamps, and on macOS its ACL, extended attributes
/// (Finder tags, quarantine, ...) and creation date.
fn copy_metadata(src: &File, dst: &File, meta: &Metadata) -> io::Result<()> {
    // independent of the rest: a target without xattr support can still take permissions and times
    #[cfg(target_os = "macos")]
    let xattrs = copy_xattrs(src, dst);
    #[cfg(not(target_os = "macos"))]
    let _ = src;
    dst.set_permissions(meta.permissions())?;
    dst.set_times(
        FileTimes::new()
            .set_accessed(meta.accessed()?)
            .set_modified(meta.modified()?),
    )?;
    // last: setting an earlier modification time would move the creation date again
    #[cfg(target_os = "macos")]
    {
        set_created(dst, meta.created()?)?;
        xattrs?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn set_created(dst: &File, created: std::time::SystemTime) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let since_epoch = created
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(io::Error::other)?;
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: libc::ATTR_CMN_CRTIME,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: 0,
    };
    let mut time = libc::timespec {
        tv_sec: since_epoch.as_secs() as libc::time_t,
        tv_nsec: since_epoch.subsec_nanos() as libc::c_long,
    };
    // SAFETY: attrs and time are valid for the call, and the buffer holds exactly the one requested attribute
    let result = unsafe {
        libc::fsetattrlist(
            dst.as_raw_fd(),
            (&raw mut attrs).cast(),
            (&raw mut time).cast(),
            size_of::<libc::timespec>(),
            0,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn copy_xattrs(src: &File, dst: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    // SAFETY: both descriptors are open for the duration of the call; a null state is allowed
    let result = unsafe {
        libc::fcopyfile(
            src.as_raw_fd(),
            dst.as_raw_fd(),
            std::ptr::null_mut(),
            libc::COPYFILE_METADATA,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
    fn move_or_copy_moves_within_a_volume() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.mp4"), tmp.0.join("b.mp4"));
        fs::write(&from, b"video").unwrap();

        assert_eq!(move_or_copy(&from, &to).unwrap(), Transfer::Moved);

        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"video");
    }

    #[test]
    fn move_or_copy_copies_across_volumes_and_keeps_the_original() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.mp4"), tmp.0.join("b.mp4"));
        fs::write(&from, b"video").unwrap();

        let transfer = move_or_copy_with(&from, &to, cross_device, copy_metadata).unwrap();

        assert_eq!(transfer, Transfer::Copied);
        assert_eq!(fs::read(&from).unwrap(), b"video");
        assert_eq!(fs::read(&to).unwrap(), b"video");
        assert!(!copy_path(&to).exists());
    }

    #[test]
    fn move_or_copy_never_overwrites_across_volumes() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.mp4"), tmp.0.join("b.mp4"));
        fs::write(&from, b"video").unwrap();
        fs::write(&to, b"other").unwrap();

        assert!(move_or_copy_with(&from, &to, cross_device, copy_metadata).is_err());

        assert_eq!(fs::read(&from).unwrap(), b"video");
        assert_eq!(fs::read(&to).unwrap(), b"other");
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

    #[cfg(target_os = "macos")]
    #[test]
    fn keeps_finder_tags_other_xattrs_and_creation_date_across_volumes() {
        use xattr::FileExt;
        const TAGS: &str = "com.apple.metadata:_kMDItemUserTags";
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();
        let file = fs::File::options().write(true).open(&from).unwrap();
        file.set_xattr(TAGS, b"tags plist").unwrap();
        file.set_xattr("user.note", b"hello").unwrap();
        // an mtime before the creation date moves the creation date back; the later mtime keeps it there
        let created = SystemTime::UNIX_EPOCH + Duration::from_secs(1_500_000_000);
        file.set_modified(created).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000))
            .unwrap();
        drop(file);
        assert_eq!(fs::metadata(&from).unwrap().created().unwrap(), created);

        move_across(&from, &to).unwrap();

        assert_eq!(
            xattr::get(&to, TAGS).unwrap().as_deref(),
            Some(&b"tags plist"[..])
        );
        assert_eq!(
            xattr::get(&to, "user.note").unwrap().as_deref(),
            Some(&b"hello"[..])
        );
        assert_eq!(fs::metadata(&to).unwrap().created().unwrap(), created);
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
    fn copies_under_a_temporary_name_until_the_copy_is_complete() {
        // a crash mid-copy must not leave a cut-off file under the target's name
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();
        let during_copy = std::cell::Cell::new(None);

        move_file_with(&from, &to, cross_device, |_, _, _| {
            during_copy.set(Some((to.exists(), copy_path(&to).exists())));
            Ok(())
        })
        .unwrap();

        assert_eq!(during_copy.get(), Some((false, true)));
        assert!(!copy_path(&to).exists());
        assert_eq!(fs::read(&to).unwrap(), b"photo");
    }

    #[test]
    fn never_overwrites_a_target_that_appears_during_the_copy() {
        let tmp = TempDir::new();
        let (from, to) = (tmp.0.join("a.jpg"), tmp.0.join("b.jpg"));
        fs::write(&from, b"photo").unwrap();

        let err = move_file_with(&from, &to, cross_device, |_, _, _| fs::write(&to, b"other"))
            .unwrap_err();

        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&from).unwrap(), b"photo");
        assert_eq!(fs::read(&to).unwrap(), b"other");
        assert!(!copy_path(&to).exists());
    }

    #[test]
    fn copy_path_is_a_hidden_sibling() {
        assert_eq!(
            copy_path(Path::new("/v/fix/.clip.mp4.fm-part")),
            Path::new("/v/fix/..clip.mp4.fm-part.fm-copy")
        );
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

        move_file_with(&from, &to, cross_device, |_, _, _| {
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
