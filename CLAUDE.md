# CLAUDE.md

Desktop batch file organizer (rename/move/delete/filter) plus a folder watcher that post-processes videos with ffmpeg and a cutter for video segments.
Tauri 2 app: SvelteKit 3 + Svelte 5 (runes) frontend in `src/`, Rust backend in `src-tauri/`.

## Commands

```sh
pnpm install            # Node version from .node-version, pnpm version from package.json "packageManager"
pnpm tauri dev          # run the app (Vite dev server on fixed port 1420)
pnpm lint               # ESLint
pnpm format             # Prettier (write); format:check in CI
pnpm check              # svelte-kit sync + svelte-check; must report 0 errors AND 0 warnings
pnpm test               # Vitest (src/**/*.test.ts, src/**/*.test.svelte.ts)
pnpm build              # static frontend build into build/

# Rust, run inside src-tauri/
cargo fmt
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked      # add "-- --include-ignored" for the tests that need ffmpeg (CI runs them on Linux)
```

Run a single frontend test: `pnpm vitest run src/lib/states/organizer-rename.test.ts`.
Run a single Rust test: `cargo test --locked <name>` inside `src-tauri/`.

## Architecture

- **SPA only.** `src/routes/+layout.ts` sets `ssr = false`; `adapter-static` with `index.html` fallback. No server code: SvelteKit server features (form actions, remote functions, `+server.ts`) do not apply.
- **State lives in classes** in `src/lib/states/*.svelte.ts` (`Organizer`, `Watcher`, `Cutter`, `ProfileStore`/`ProfileSelection` for saved organizer profiles, `ChipDrop` for drag and drop,
  `VideoDurations`, `home` for `~` expansion, `zoom`; `VideoJob` runs one ffmpeg job for `Watcher` and `Cutter`) using `$state`/`$derived`. Components in `src/lib/components/` are thin views over these.
  Profiles are one JSON file each in `<app config dir>/profiles`; format, parsing and versioning (`PROFILE_VERSION`) in `organizer-profiles.ts`.
- **Pure logic is split out** of the state classes into plain `.ts` modules (`organizer-filters.ts`, `organizer-rename.ts`, `organizer-scan.ts`, `organizer-operations.ts`, `cutter-segments.ts`, `cutter-keys.ts`, `utils/`) so it can be unit tested without Svelte. Put new logic there and test it. In `.svelte.ts` files ESLint (`svelte/prefer-svelte-reactivity`) demands `SvelteMap`/`SvelteSet` even for local helpers; plain `.ts` modules can use `Map`/`Set`.
- **File system access** goes primarily through `@tauri-apps/plugin-fs` from the frontend. Permissions are declared in `src-tauri/capabilities/default.json`; a new fs call usually needs a matching `fs:allow-*` entry there.
- **Rust commands** (`#[tauri::command]`) exist only for what the plugins cannot do: `write_tagged_files` (macOS Finder tags from xattrs, `tagged_files.rs`), `move_to_trash` (`trash` crate; symlinks via NSFileManager on macOS, `trash_paths.rs`), `move_file` (rename with copy fallback across volumes, `file_move.rs`), `move_or_copy_file` (as Finder/Explorer when dragging: moved within a volume, copied to another one, `file_move.rs`) in `src-tauri/src/lib.rs`; `open_folder` (show a folder in Finder/Explorer, `file_browser.rs`); ffmpeg/ffprobe handling (`check_ffmpeg`, `new_video_job`, `process_video`, `cancel_video`, `cancel_all_videos`, `get_video_duration`, `cut_video`) in `src-tauri/src/watcher/` (`mod.rs` commands, `cut.rs` the cutter's segments, `jobs.rs` job registry, `ffmpeg.rs` arguments and process handling). `allow_video_preview` (`video_preview.rs`) lets the cutter's player read the chosen video: the asset protocol's scope in `tauri.conf.json` is empty on purpose. `ffmpeg_pids.rs` records started ffmpeg processes and stops leftovers of a killed app at the next start. Register new commands in the `invoke_handler` in `lib.rs`. The app menu is built in `menu.rs` (macOS adjusts the default menu, Windows/Linux build their own; code for one platform must not leave unused imports on the others, as clippy runs on all three in CI), the About box in `about.rs`, the menu item "Open Profiles Folder" in `profiles_folder.rs` (its path must match `ProfileStore.dir()`).
- **`src-tauri/build.rs`** generates the dependency license list (cargo + npm) into `OUT_DIR`; it shells out to `cargo metadata` and reads `node_modules`.
- **Regex input from users** is validated with `safe-regex2` before use (ReDoS protection). Keep that for any new user-supplied pattern. Globs (Include/Exclude) are not turned into regexes: `compileGlob` in `organizer-filters.ts` matches them in bounded time.

## Conventions

- **Svelte 5, current syntax only.** No `class:` directives (use `class={[...]}` / `class={{...}}`), no `use:` actions (use `{@attach ...}` with `Attachment` from `svelte/attachments`), no `{@const}` (use `{const x = $derived(...)}`), no stores or `export let`. `pnpm check` flags deprecated syntax as warnings; keep it at zero.
- **`.svelte.ts` classes:** no TypeScript parameter properties (`constructor(private x)`); Svelte only strips types. A `$derived`
  that reads a field set in the constructor is assigned in the constructor too (`this.x = $derived(...)`).
- **Tests of state classes:** `$effect`s run only after `await tick()`; `flushSync()` is not enough for them.
- **Icons** are hand-drawn SVG paths in `src/lib/components/Icon.svelte` (24×24, stroke `currentColor`); add new ones there
  rather than adding an icon package. Icon-only buttons get `class="icon-btn"`, a `title` and an `aria-label`.
- TypeScript strict, `checkJs` on. Prettier: print width 120, LF.
- **Two TypeScripts side by side:** `typescript` is the TS 6 API (`npm:@typescript/typescript6`), because
  typescript-eslint does not support TS 7 yet; TS 7 is `@typescript/native` and does the type checking
  (`svelte-check --tsgo`, Svelte files via the `contentMappers` entry in `tsconfig.json`). Bump them separately;
  once typescript-eslint supports TS 7, `typescript` can become TS 7 itself.
- Rust: edition 2024, `rust-version` in `Cargo.toml` tracks the highest MSRV among dependencies. Clippy warnings are errors.
- Commits follow Conventional Commits (enforced by commitlint): `feat:`, `fix:`, `build:`, `chore:`, `refactor:` ...
- Git hooks via Lefthook (`lefthook.yml`, installed by `pnpm install`): pre-commit runs Prettier + ESLint on staged files,
  `pnpm check` when `src/` changes, `cargo fmt` + clippy when `src-tauri/` changes; commit-msg runs commitlint. Fixes are
  re-staged only for files that were already staged (`stage_fixed`), never `git add` whole folders in hooks.
- **Bug fixes are test-first.** Write a test that reproduces the bug, run it and confirm it fails for the
  reason of the bug (not because of a typo or a missing mock), and only then write the fix. The same test
  must pass afterwards.
- Record user-facing changes in `CHANGELOG.md` under `[Unreleased]`.

## Releases

1. On a branch `chore/release-<x.y.z>`: `pnpm version <x.y.z>` — `scripts/version.mjs` syncs the version into `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and `Cargo.lock` (`.npmrc` disables npm's own tag). Rename `[Unreleased]` in `CHANGELOG.md` to `[<x.y.z>] - <date>`, add an empty `[Unreleased]` above and the compare link below.
2. Merge to `main`, then `git checkout main && git pull`, `git tag -a v<x.y.z> -m "Release v<x.y.z>"` and `git push --follow-tags`.
3. `.github/workflows/release.yml` takes the release notes from the version's `CHANGELOG.md` section (`scripts/release-notes.mjs`; no section, no release), builds macOS (universal), Windows and Linux via `tauri-action`, signs updater artifacts and creates a **draft** release.
4. Check the draft on GitHub and publish it: only then does the in-app updater see it.

## CI and dependencies

- GitHub Actions are pinned to commit SHAs with a version comment; Dependabot updates both. Keep new actions pinned the same way and give each job minimal `permissions`.
- CI runs frontend and backend jobs on Linux, Windows and macOS, plus `cargo audit`. Linux needs the WebKitGTK/ayatana packages listed in the workflows; keep `ci.yml` and `release.yml` in sync.
- Dependabot opens weekly grouped PRs for npm, cargo and actions.
