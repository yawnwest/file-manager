# Changelog

## [Unreleased]

### Added

- Watcher: the video being processed shows a progress bar with the share done and the time left, e.g. "42 % · ~3 min left". The time left appears after a few seconds, once it is steady. When ffprobe cannot tell the length of the video, the processed time is shown instead (e.g. "1:23 processed").
- Organizer: profiles. Save the current settings under a name and load them again from the Profile menu below the folder field. When saving you choose which parts go into the profile (Filters incl. Recursive, Action, and the Move target or Rename patterns when that action is chosen); loading a profile sets only those parts and never the folder. A ● turns yellow when the settings differ from the loaded profile; Revert sets them back. Profiles are stored as one JSON file each in the app's config folder (`~/Library/Application Support/eu.manwol.file-manager/profiles` on macOS, `%APPDATA%\eu.manwol.file-manager\profiles` on Windows, `~/.config/eu.manwol.file-manager/profiles` on Linux). File → Open Profiles Folder shows that folder in Finder, Explorer or the file manager.
- Watcher: the new button next to the folder field shows the watched folder in Finder, Explorer or the file manager; clicking `rotate_left/`, `rotate_right/`, `fix/` or `output/` shows that subfolder. Videos dragged from Finder or Explorer onto `rotate_left/`, `rotate_right/` or `fix/` are put into that folder and processed, the way Finder and Explorer do it: moved from the same drive, copied from another drive (the original stays there). A file of the same name there is never overwritten. A video is processed only once it is there completely, one that is still being moved cannot be dropped again, and the log shows "Moving…" until it is there. A file the Finder no longer finds (e.g. moved away already) is reported instead of being ignored. If the app is closed or crashes meanwhile, the video is put in place at the next start (a copy that was cut off is removed; the original stays where it was).
- Watcher: remembers the watched folder and starts watching it again when the app starts. A path that is not a folder is not remembered; clearing the field forgets the folder. If the folder is on a drive that is not connected yet, the watcher shows "Waiting for drive" and starts as soon as it is there; a drive ejected while watching is picked up again the same way. A folder missing on a drive that is there (or on the system disk), e.g. a typo, is reported as "Folder not found" instead of being waited for. The watched folder itself is never created, so no stray empty folder takes the place of a missing drive.

- `~` in the folder fields (Organizer folder, Move target, Watcher folder) stands for the home folder, as in a terminal: `~/Movies` is the Movies folder in your home folder. The watcher remembers the resolved folder; a profile keeps the Move target as typed.

### Changed

- macOS menu: the full screen item reads "Enter Full Screen" / "Exit Full Screen" instead of "Toggle Full Screen", and Close Window is no longer listed twice (it stays in File).
- The buttons for choosing a folder (Organizer, Move target, Watcher) and for reloading the folder show icons instead of "Open …" and "↺"; hovering them shows what they do.
- Watcher: watching starts only when you press Enter, leave the folder field or pick a folder in the Open dialog, no longer at every pause while typing. The cursor stays in the field after Enter, and leaving the field afterwards does not start the same folder a second time. ffmpeg works in its own `.fm-tmp` folder; a `tmp` folder is never cleared any more (one left over from earlier versions can be deleted by hand).
- Watcher: ffmpeg is no longer stopped after a fixed 30 minutes, so long rotations (e.g. 4K) can finish. It is only stopped when it reports no progress for 5 minutes.
- Watcher: also processes `.asf`, `.m2v`, `.mp4v` and `.ogg` videos; it now uses the same list of video types as the organizer.
- Delete all, Rename all and Move all stay disabled after a filter change until the rescan has finished, and a rescan waits for a running operation.
- Write tagged-files.txt (macOS) reads Finder tags directly from the files instead of through Spotlight. It now also works on drives without a Spotlight index (where it used to delete every `tagged-files.txt`) and picks up tags that are not indexed yet.
- Updated frontend and backend dependencies; resolves all known `pnpm audit` advisories in the dev toolchain.
- Rust backend moved to edition 2024.
- Migrated components to current Svelte 5 syntax (class objects/arrays, attachments, `$derived` declarations).
- CI: actions pinned to commit SHAs, Node version pinned via `.node-version`, added `cargo audit`, unified Linux build packages between CI and release.
- Git hooks: Lefthook replaces husky and lint-staged; the pre-commit hook no longer stages unrelated changes in `src-tauri/`.

### Fixed

- Rename: clicking a pattern button twice (e.g. `S01E01`) crashed the window with "500 Internal Error". The pattern is now reported as `The group name "episode" is used more than once` instead.
- Watcher: when ffmpeg lacks the encoder a video needs (e.g. Theora `.ogv` with an ffmpeg built without libtheora, as the current Homebrew one), the log names the missing encoder instead of only "Encoder not found".
- Watcher: after the window was reloaded, ffmpeg jobs of the previous page kept running, and the same video could be processed by several ffmpeg at once that wrote to the same file and never finished. Such jobs are now stopped before the watcher starts a new one, also when the app itself was killed (crash, force quit): it records the ffmpeg processes it starts and stops those of a previous run at the next start.
- Watcher: ignores the hidden `._` files macOS writes next to videos on USB sticks and other FAT/exFAT drives; they ended in `.mkv` etc. and were queued as videos.
- Organizer: these hidden `._` files now count as system files too. "Exclude system files" hides them, and a folder that holds nothing else counts as empty.
- Rename: renaming an entry to another entry's current name (swaps such as `x-y` ↔ `y-x`, or chains) overwrote and lost a file. Affected files are now parked under a temporary name first and moved back if their rename fails.
- Rename: changing only the letter case (`photo.JPG` → `Photo.JPG`) failed with "Already exists" on macOS and Windows.
- Rename: when a folder and entries inside it were renamed together, every entry inside it failed. Entries are now renamed from the deepest level up.
- Rename: a pattern that results in an empty name renamed files to just their extension (e.g. `.jpg`), which hides them. Such entries are now left alone.
- Rename with `$<length>`: a length from the previously scanned folder could end up in a name, and with many videos some lengths went missing (too many ffprobe processes at once), so Rename all skipped those videos silently.
- Delete all: a listed folder went to the Trash as a whole, taking along entries inside it that were marked as ignored or hidden by an Exclude pattern. Such a folder is now kept ("Contains ignored entries" / "Contains excluded entries") and its listed contents are trashed one by one.
- Delete all with "Is empty" and Recursive refused a folder that only held empty entries with "Not empty". It now goes to the Trash together with its contents.
- Delete all: when moving to the Trash failed part way, every entry was reported as failed, including those already in the Trash. Moving to the Trash also no longer blocks the window.
- Delete all (macOS): symlinks could not be moved to the Trash at all. The link's target is never touched.
- Move to another drive or partition failed with "Cross-device link". Files are now copied and the original is removed once the copy is complete, keeping permissions, times and, on macOS, Finder tags, other extended attributes and the creation date; an existing file at the target is never overwritten. The copy gets its name only once it is complete, so an interrupted copy (crash, drive unplugged) never leaves a cut-off file under the real name; it stays behind as a hidden `.<name>.fm-copy`.
- Organizer: symlinks to files were handled as folders, and broken symlinks were reported as "Not found" by every operation. Both now count as files; links to folders still count as folders and are not scanned into.
- Orphan filter: "Only orphans" listed every file until partner extensions were entered, so Delete all could trash the whole folder; nothing is listed now until an extension is entered, which may also be written with a leading dot (`.jpg`). Files with `_o` in their name (e.g. `photo_of_cat.raf`, `scan_o1.tif`) were listed as orphans next to their partner; the camera naming `IMG_O1234` is now only applied to `.AAE` sidecars.
- Include/Exclude patterns with many `*` (e.g. `*a*a*a*a*a*b`) could freeze the app for seconds on every scan.
- Folder fields: typing a path was impossible, every `/` disappeared as soon as it was typed. Pasting a path removed every quote character (breaking names such as `Bob's Photos`) and replaced the whole field instead of inserting at the cursor.
- Watcher: fixing or rotating a video kept only one audio and one subtitle track and dropped MKV attachments such as fonts before deleting the original. All tracks and attachments are kept now; rotation only re-encodes the first video stream.
- Watcher: a video could be deleted without being processed, or processed while still incomplete: when it was replaced by a file of the same name during processing, or when a downloader wrote it with its final size set up front (aria2, torrent clients). The input is now only deleted if it is still the file that was processed, and a file must keep its size and modification time before it is queued.
- Watcher: when the watched folder itself was named `fix`, `rotate_left` or `rotate_right`, videos placed directly in it were processed and the originals deleted.
- Watcher: a processed video could replace a file that was put into `output/` under the same name while ffmpeg was running.
- Watcher: "Cancel current" (and changing the watched folder) was ignored while a video was still being probed, and after a reload of the window a cancel could hit the wrong video or stop the next one right away.
- Watcher: a video could be queued twice (when the watched path contains a symlink such as `/tmp` on macOS, or when the folder was changed while a video of the same name was being processed); the second run then failed.
- Watcher (Linux, Windows): after an operation folder was deleted or moved away, videos dropped into the recreated folder were never processed.
- Watcher: rotated HEVC videos (the iPhone default) were tagged `hev1`, which QuickTime and Photos refuse to play; they are tagged `hvc1` now. Rotating WebM videos encoded as VP8 or AV1 always failed.
- Watcher: "fix" did not regenerate missing timestamps (`-fflags +genpts` had no effect as an output option).
- Windows: every ffmpeg and ffprobe run briefly opened a console window.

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
