# Changelog

## [Unreleased]

### Fixed

- Include/Exclude patterns with many `*` (e.g. `*a*a*a*a*a*b`) could freeze the app for seconds on every scan. Patterns are now matched without regular expressions, in bounded time; what they match is unchanged.
- Watcher: when the folder was changed while a video was being processed, a video with the same name in the new folder could be queued twice. The second run then failed, because the first had already deleted the file.
- Watcher: after the window was reloaded while a video was being processed, the next videos got the same job ids as the old ones. Cancelling could then hit the wrong video or nothing at all, and a late cancel could stop the next video right away. Job ids are now handed out by the app's backend and never repeat; a cancel only applies to a video that is waiting or being processed.
- Delete (macOS): symlinks could not be moved to the Trash at all; Finder refused them with "you don't have the necessary permission". Symlinks now go to the Trash directly (without Finder; the link's target is not touched).
- Organizer: broken symlinks (whose target is gone) were listed, but Delete, Move and Rename reported them as "Not found". They are now handled like files, and a rename or move never replaces a broken symlink that is in the way.
- Rename with `$<length>`: for a folder with many videos, the length of every video was read at the same time, one ffprobe process each. That could hit the limit of open files, and the affected videos were then silently skipped by Rename all. At most 4 lengths are now read at a time.
- Watcher: rotating a long video (e.g. 4K) always failed after 30 minutes with "ffmpeg timed out". There is no limit on the total time any more; ffmpeg is only stopped when it reports no progress for 5 minutes.
- Watcher (Linux, Windows): after an operation folder was deleted or moved away, the watcher recreated it but went on watching the old one, so videos dropped into the new folder were never processed. A recreated or replaced operation folder is now watched again, and videos already in it are queued.
- Typing a path into the Organizer's or the Watcher's folder field was impossible: every `/` disappeared as soon as it was typed. The field now keeps the text as typed; trailing slashes are only ignored when the folder is used.
- Move (macOS): files moved to another volume lost their Finder tags and other extended attributes and their creation date. These are now copied along with the file.
- Watcher: a video that a downloader writes straight into an operation folder could be processed (and then deleted) before the download finished, if the downloader sets the final file size first (preallocation, e.g. aria2 or torrent clients). The watcher now also waits until the modification time stops changing.
- Only orphans: a file with `_o` and a digit in its name (e.g. `scan_o1.tif`) was looked up without the `o` and listed as an orphan although `scan_o1.jpg` was right next to it. The `_O` naming of camera sidecars now only applies to `.AAE` files.
- Delete: with a recursive scan, a listed folder went to the Trash as a whole, taking along the files and folders inside it that an Exclude pattern hid from the list. Such folders are now kept ("Contains excluded entries") and their listed contents are trashed one by one.
- Watcher: if a video was replaced by another file of the same name while it was being processed, the new file was deleted when processing finished, without ever being processed. The input is now only deleted if it is still the file that was processed; otherwise it is kept and queued again.
- Watcher: `.asf`, `.m2v`, `.mp4v` and `.ogg` videos were ignored, because the watcher had its own, shorter list of video types. It now uses the same list as the organizer.
- Rename: an empty "Rename to" pattern (or one that results in an empty name) renamed files to just their extension, e.g. `.jpg`, which hides them. Entries whose new name would be empty, `.` or `..` are now left alone.
- Windows: every ffmpeg and ffprobe run (reading video lengths, processing videos) briefly opened a console window. They now run without one.
- Organizer: symlinks to files were handled as folders: renaming dropped their extension, Move skipped them and the Exclude Files/Exclude Folders filters applied the wrong way round. Links to files (and dangling links) count as files now; links to folders still count as folders and are not scanned into.
- Watcher: a video could be queued twice when the watched path contains a symlink (e.g. `/tmp` on macOS), once under the typed path and once under the real one; the second job then failed. Files are now recognized by operation folder and name.
- Pasting a path removed every quote character, breaking names such as `Bob's Photos`, and replaced the whole field. Only quotes around the whole pasted path are removed now, and the text is inserted at the cursor like a normal paste.
- Delete all: when moving to the Trash failed part way, every entry was reported as failed, including those already in the Trash. Each entry now shows whether it was actually moved. Moving to the Trash also no longer blocks the window while it runs.
- Organizer: Delete all, Rename all and Move all could run on an outdated list when clicked right after a filter change, before the rescan had started, and a rescan during an operation took over its state. The buttons now stay disabled until the rescan has finished, and a rescan waits for a running operation.
- Watcher: "fix" did not regenerate missing timestamps, because `-fflags +genpts` was passed as an output option, where it has no effect. It is now applied while reading the input.
- Watcher: a processed video could replace a file that was put into `output/` under the same name while ffmpeg was running, because the free name was picked before processing. The name is now picked when the video is moved, and existing files are never replaced.
- Watcher: typing a folder path started watching every intermediate path the typing paused on, creating the working folders there and permanently deleting the contents of any existing `tmp` folder. Watching now starts only on Enter, when leaving the field or from the Open dialog, and ffmpeg works in its own `.fm-tmp` folder; a `tmp` folder is never cleared anymore (one left over from earlier versions can be deleted by hand).
- Delete all: an entry marked as ignored was moved to the Trash anyway when its folder was listed too, because the whole folder was trashed. Such a folder is now kept ("Contains ignored entries") and only its other listed entries are deleted.
- Watcher: rotating WebM videos encoded as VP8 or AV1 always failed, because unknown codecs fell back to H.264, which WebM does not accept. VP8 is re-encoded with libvpx and AV1 with libsvtav1 now.
- Rename with `$<length>`: switching folders while video lengths were still being read could put the length of a video from the previous folder into the name of a same-named video in the new one. Lengths are now always read for the current folder.
- Delete all with "Is empty" and Recursive: a folder that the scan listed because it only held empty entries was refused with "Not empty", since its contents were still on disk when it was checked. Such a folder now goes to the Trash together with its contents, unless one of them is ignored or something new appeared in it.
- Move failed with "Cross-device link" when the target folder was on another drive or partition. Files are now copied (keeping permissions and modification time where the target file system supports them) and the original is removed once the copy is complete; an existing file at the target is never overwritten.
- Rename: changing only the letter case of a name (`photo.JPG` → `Photo.JPG`) always failed with "Already exists" on macOS and Windows. Such entries now go through a temporary name; on case-sensitive file systems an existing different file is still never overwritten.
- Recursive rename: when a folder and entries inside it were renamed together, the folder was renamed first and every entry inside it failed. Entries are now renamed from the deepest level up.
- Watcher: rotated HEVC videos (the iPhone default) were written with the `hev1` tag, which QuickTime and Photos refuse to play, after the original had been deleted. They are tagged `hvc1` now.
- Watcher: when the watched folder itself was named `fix`, `rotate_left` or `rotate_right`, videos placed directly in it were processed and the originals deleted. Each operation folder now has its own watcher, so only videos inside the operation subfolders are processed. Working folders removed while watching are recreated again also when the watched path contains a symlink (e.g. `/tmp` on macOS).
- Watcher: "Cancel current" (and changing the watched folder) had no effect while a video was still being probed; ffmpeg then ran to the end and deleted the original. Cancelling is now remembered per job, so the video is left untouched whenever it is cancelled before its output is in place.
- Watcher: fixing or rotating a video kept only one audio and one subtitle track (and dropped MKV attachments such as fonts) before deleting the original. All video, audio and subtitle tracks and attachments are kept now; rotation only re-encodes the first video stream, so embedded cover art is copied unchanged.
- Write tagged-files.txt reads Finder tags directly from the files instead of through Spotlight. On drives without a Spotlight index it found nothing and deleted every existing `tagged-files.txt`; it now also works there and picks up tags that are not indexed yet. A symlink pointing back to a parent folder no longer crashes the app in recursive mode.
- Orphan filter: ticking "Only orphans" listed every file as an orphan until partner extensions were entered, so "Delete all" could trash the whole folder. Nothing is listed now until an extension is entered. Partner extensions may also be written with a leading dot (`.jpg`).
- Orphan filter: files whose name contains `_o` at the start of a word (e.g. `photo_of_cat.raf`) were listed as orphans even when their partner existed. Only the camera prefix `_O` followed by a digit (`IMG_O1234`) is normalized now.
- Rename no longer overwrites and loses a file when one entry is renamed to another entry's current name (swaps such as `x-y` ↔ `y-x`, or chains). Affected files are parked under a temporary name first and moved back if their rename fails.

### Changed

- Updated frontend and backend dependencies; resolves all known `pnpm audit` advisories in the dev toolchain.
- Rust backend moved to edition 2024.
- Migrated components to current Svelte 5 syntax (class objects/arrays, attachments, `$derived` declarations).
- CI: actions pinned to commit SHAs, Node version pinned via `.node-version`, added `cargo audit`, unified Linux build packages between CI and release.
- Git hooks: Lefthook replaces husky and lint-staged; the pre-commit hook no longer stages unrelated changes in `src-tauri/`.

## [0.7.0] - 2026-10-17

### Added

- Sort files alphabetically.
- Delete directories and files to trash instead of deleting it permanently.

### Changed

- Updated frontend and backend dependencies to newer compatible versions.

## [0.6.0] - 2026-07-18

### Added

- Video length metadata can now be used in rename patterns for video files, enabling more dynamic naming based on duration.
- Paste handling now strips surrounding single and double quotes from paths before applying them.

### Changed

- Updated frontend and backend dependencies to newer compatible versions.

## [0.5.0] - 2026-05-08

### Added

- Orphan file filter: show only files that have no partner with a matching base name and one of the configured extensions (e.g. `.raf` files without a corresponding `.jpg`/`.heic`). Camera naming variants with `_O`/`_o` (e.g. `IMG_O1234.AAE`) are normalized to match against the main base name.
- Write tagged-files.txt (macOS only): writes a `tagged-files.txt` per directory listing all items that have a macOS Finder tag. Respects the Recursive setting.

## [0.4.2] - 2026-04-24

### Changed

- Fix operation now uses stream copy (`-c copy`) with timestamp repair for all formats instead of format-specific re-encoding

## [0.4.1] - 2026-04-21

### Fixed

- ffmpeg and ffprobe are now found on macOS when installed via Homebrew (`/opt/homebrew/bin`) and the app environment does not inherit the shell PATH
- Fix operation now uses format-specific encoder settings instead of generic H.264 for all formats
- Rotate operation (left/right) detects the original codec via ffprobe and applies matching lossless encoder settings

## [0.4.0] - 2026-04-20

### Added

- Video watcher: monitor a folder for new videos and automatically process them with ffmpeg
- Supported operations: rotate left, rotate right, fix encoding (re-encode to H.264 with fixed keyframes)

## [0.3.0] - 2026-04-19

### Added

- Move files to a target folder
- Dark mode

### Changed

- Reworked scan filters with improved filter options (e.g. exclude folders)

### Fixed

- Zoom out did not work correctly
- Update process did not complete correctly

### Performance

- Improved counting of empty directories

## [0.2.1] - 2026-04-02

### Fixed

- App did not reload after update on macOS
- Empty folder remover did not work when $HOME was not set (Windows)

## [0.2.0] - 2026-04-02

### Added

- Empty folder remover

## [0.1.0] - 2014-03-29

### Added

- Batch rename using match pattern (regex) and rename pattern with group references
- Insert captured groups into rename pattern via clickable buttons
- Filter files by name pattern
- Per-file ignore checkbox and override rename pattern
- Ignore system files
- Auto-updater: checks for new releases on launch and prompts to install
- Zoom in/out via keyboard shortcuts

[0.7.0]: https://github.com/yawnwest/file-manager/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/yawnwest/file-manager/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/yawnwest/file-manager/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/yawnwest/file-manager/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/yawnwest/file-manager/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/yawnwest/file-manager/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/yawnwest/file-manager/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/yawnwest/file-manager/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/yawnwest/file-manager/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/yawnwest/file-manager/releases/tag/v0.1.0
