# File Manager

A desktop file batch-renaming tool.

## Features

- Browse folders via dialog or manual path entry
- Filter files by name pattern
- Match files using regex capture groups
- Rename files using a pattern with group references (`$<groupName>`)
- Insert captured groups into the rename pattern with one click
- Move files to a target folder
- Remove empty folders
- Filter orphaned sidecar files (e.g. RAW files without a matching JPEG/HEIC partner)
- Write a `tagged-files.txt` listing macOS Finder-tagged items per directory (macOS only)
- Watch a folder and automatically process new videos with ffmpeg (rotate, fix encoding)
- Cut segments out of a video with ffmpeg, with a built-in player to pick the times
- Use video duration metadata in rename patterns for more dynamic naming
- Auto-update on launch

## Installation

### macOS

Download the `.dmg` from the [latest release](../../releases/latest), open it, and drag the app to your Applications folder.

Since the app is not code-signed, macOS may show a "damaged" error. To fix this, run:

```sh
xattr -cr /Applications/File\ Manager.app
```

## Development

**Prerequisites:** [Node.js](https://nodejs.org), [pnpm](https://pnpm.io), [Rust](https://rustup.rs)

```sh
pnpm install
pnpm tauri dev
```

### Other commands

| Command       | Description          |
| ------------- | -------------------- |
| `pnpm build`  | Build for production |
| `pnpm test`   | Run tests            |
| `pnpm lint`   | Lint source files    |
| `pnpm format` | Format source files  |

## License

MIT @ yawn west
