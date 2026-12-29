# Changelog

## [Unreleased]

### Added

- Cutter: a new tab that cuts segments out of a video. Set start and end while watching the video (keys I and O) or type them (`130` is 1:30), add as many segments as you like and cut them all at once into `<video name>/<video name> 1.mp4`, `<video name> 2.mp4` and so on. Cutting again replaces them. "Exact cut" re-encodes to start exactly at the chosen time.

### Changed

- New app icon: a pixel-art folder.
- Updated dependencies.

## [0.8.0] - 2026-12-21

### Added

- Organizer: profiles. Save the current settings (filters, action, Move target or Rename patterns) under a name and load them again from the Profile menu. File → Open Profiles Folder shows where they are stored.
- Watcher: drag videos from Finder or Explorer onto `rotate_left/`, `rotate_right/` or `fix/` to process them. They are moved from the same drive and copied from another drive, as Finder and Explorer do. The folder button and the folder names open the folders in Finder, Explorer or the file manager.
- Watcher: a progress bar with the time left for the video being processed.
- Watcher: remembers the watched folder and starts watching it again when the app starts. A folder on a drive that is not connected waits for the drive ("Waiting for drive"), also after the drive was ejected; a mistyped folder is reported as "Folder not found".
- `~` in the folder fields stands for the home folder, e.g. `~/Movies`.

### Changed

- Watcher: watching starts when you press Enter, leave the folder field or choose a folder, no longer while typing.
- Watcher: long jobs (e.g. 4K rotations) are no longer stopped after 30 minutes, only when ffmpeg makes no progress for 5 minutes.
- Watcher: also processes `.asf`, `.m2v`, `.mp4v` and `.ogg` videos.
- Write tagged-files.txt (macOS) reads the Finder tags from the files themselves, so it also works on drives without a Spotlight index.
- The folder buttons show icons; the macOS menu reads "Enter Full Screen" / "Exit Full Screen".
- Updated dependencies.

### Fixed

- Rename: renaming entries to each other's names (e.g. swapping `x-y` and `y-x`) overwrote and lost a file.
- Delete all: a listed folder went to the Trash with everything in it, including entries that were ignored or hidden by an Exclude pattern.
- Orphan filter: "Only orphans" listed every file until partner extensions were entered, so Delete all could trash the whole folder.
- Move to another drive failed with "Cross-device link". Files are now copied, with their tags and dates, and the original is removed once the copy is complete.
- Folder fields: typing a `/` was impossible.
- Watcher: fixing or rotating a video kept only one audio and one subtitle track and dropped attachments such as fonts.
- Watcher: a video could be deleted without being processed, or processed while it was still being downloaded.
- Watcher: after a reload or a crash, old ffmpeg jobs kept running and could process the same video several times.
- Watcher: rotated iPhone videos (HEVC) did not play in QuickTime and Photos; rotating WebM videos (VP8, AV1) failed.
- Windows: every ffmpeg run briefly opened a console window.
- Minor bug fixes in Rename, Delete all, the Organizer and the Watcher.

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

[0.8.0]: https://github.com/yawnwest/file-manager/compare/v0.7.0...v0.8.0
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
