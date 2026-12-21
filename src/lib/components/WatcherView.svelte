<script lang="ts">
  import { Watcher, SUBFOLDERS, type Operation } from "../states/watcher.svelte";
  import { getCurrentWebview } from "@tauri-apps/api/webview";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { message, open } from "@tauri-apps/plugin-dialog";
  import { onDestroy } from "svelte";
  import { cleanPaste } from "../utils/paste-handlers";
  import { errMsg } from "../utils/errors";
  import { dropPositionToCss, type DropView } from "../utils/drop-position";
  import { ChipDrop } from "../states/chip-drop.svelte";
  import { describeProgress } from "../utils/progress";
  import Icon from "./Icon.svelte";

  const watcher = new Watcher();
  onDestroy(watcher.cleanup);
  void watcher.restore();

  const OPERATION_LABELS: Record<string, string> = {
    rotate_left: "Rotate Left",
    rotate_right: "Rotate Right",
    fix: "Fix",
  };

  async function openFolder() {
    const selected = await open({ directory: true });
    if (selected !== null) {
      watcher.path = selected;
      await watcher.apply();
    }
  }

  async function showFolder(subfolder?: Parameters<Watcher["openFolder"]>[0]) {
    try {
      await watcher.openFolder(subfolder);
    } catch (e) {
      await message(errMsg(e), { title: "Show folder", kind: "error" });
    }
  }

  let dropView: DropView = {
    windows: false,
    physicalWidth: 0,
    physicalHeight: 0,
    scaleFactor: 1,
    cssWidth: 0,
    cssHeight: 0,
  };

  const chipDrop = new ChipDrop({
    async measure() {
      const [size, scaleFactor] = await Promise.all([getCurrentWebview().size(), getCurrentWindow().scaleFactor()]);
      dropView = {
        windows: navigator.userAgent.includes("Windows"),
        physicalWidth: size.width,
        physicalHeight: size.height,
        scaleFactor,
        cssWidth: window.innerWidth,
        cssHeight: window.innerHeight,
      };
    },
    chipAt(position) {
      if (!watcher.watching) return null;
      const { x, y } = dropPositionToCss(position, dropView);
      const chip = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-operation]");
      return (chip?.dataset.dropOperation as Operation | undefined) ?? null;
    },
    move: (paths, operation) => watcher.moveIntoFolder(paths, operation),
    async report(title, text) {
      await message(text, { title, kind: "warning" });
    },
  });

  $effect(() => {
    let unlisten: (() => void) | undefined;
    let stopped = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload }) => chipDrop.handle(payload))
      .then((fn) => (stopped ? fn() : (unlisten = fn)))
      .catch(console.error);
    return () => {
      stopped = true;
      unlisten?.();
    };
  });
</script>

<div class="view">
  <section class="folder-selector">
    <div class="field">
      <label for="watch-folder">Folder</label>
      <input
        id="watch-folder"
        placeholder="Enter a folder path and press Enter..."
        bind:value={watcher.path}
        onchange={() => watcher.apply()}
        onkeydown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        class={{ invalid: !watcher.pathIsValid }}
        aria-invalid={!watcher.pathIsValid || undefined}
        {@attach cleanPaste}
      />
      <button class="icon-btn" onclick={openFolder} title="Choose folder …" aria-label="Choose folder">
        <Icon name="folder" />
      </button>
      <button
        class="icon-btn"
        onclick={() => showFolder()}
        disabled={!watcher.watching}
        title="Show folder in Finder / Explorer"
        aria-label="Show folder in Finder / Explorer"
      >
        <Icon name="reveal" />
      </button>
      <span
        class={["status-badge", { active: watcher.watching, waiting: watcher.waitingForFolder }]}
        title={watcher.waitingForFolder
          ? "Watching starts as soon as the folder is there, e.g. when the drive is connected"
          : undefined}
      >
        {watcher.watching ? "● Watching" : watcher.waitingForFolder ? "◌ Waiting for folder" : "○ Stopped"}
      </span>
    </div>
    <p class="error path-error" aria-live="polite">{watcher.pathError}</p>
    <p class="error ffmpeg-error" aria-live="polite">{watcher.ffmpegError}</p>
  </section>

  {#if watcher.path && watcher.pathIsValid}
    <section class="folders-info">
      {#each SUBFOLDERS as op (op)}
        <button
          class={[
            "chip",
            "input",
            { "drop-zone": chipDrop.dragging && watcher.watching, "drop-target": chipDrop.dropTarget === op },
          ]}
          data-drop-operation={op}
          onclick={() => showFolder(op)}
          disabled={!watcher.watching}
          title="Show {op}/ in Finder / Explorer, or drop videos here to move them in"
        >
          {op}/
        </button>
      {/each}
      <button
        class="chip output"
        onclick={() => showFolder("output")}
        disabled={!watcher.watching}
        title="Show output/ in Finder / Explorer"
      >
        → output/
      </button>
    </section>
  {/if}

  <div class="log-container">
    {#if watcher.log.length === 0}
      <p class="empty-state">
        {watcher.watching
          ? "Watching for files… Drop a video into one of the subfolders, or onto its name above."
          : "Set a folder above to start watching."}
      </p>
    {:else}
      <div class="log-header">
        {#if watcher.log.some((e) => e.status === "processing")}
          <button class="btn-cancel" onclick={() => watcher.cancelCurrent()}>Cancel current</button>
        {/if}
        {#if watcher.log.some((e) => e.status === "done" || e.status === "error")}
          <button class="btn-clear" onclick={() => watcher.clearFinished()}>Clear finished</button>
        {/if}
      </div>
      <table class="log-table">
        <thead>
          <tr>
            <th>File</th>
            <th>Operation</th>
            <th>Status</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {#each watcher.log as entry (entry.id)}
            <tr class={{ "row-error": entry.status === "error", "row-done": entry.status === "done" }}>
              <td class="col-filename" title={entry.filePath}>{entry.filename}</td>
              <td class="col-operation">{OPERATION_LABELS[entry.operation] ?? entry.operation}</td>
              <td class="col-status">
                {#if entry.status === "moving"}
                  <span class="status-processing" title="Moving the video into {entry.operation}/">Moving…</span>
                {:else if entry.status === "queued"}
                  <span class="status-queued">Queued</span>
                {:else if entry.status === "processing"}
                  {#if entry.progress}
                    {const progress = $derived(describeProgress(entry.progress, Date.now()))}
                    <span class="status-processing progress">
                      {#if progress.fraction !== null}
                        <progress max="1" value={progress.fraction}></progress>
                      {/if}
                      {progress.label}
                    </span>
                  {:else}
                    <span class="status-processing">Processing…</span>
                  {/if}
                {:else if entry.status === "done"}
                  <span class="status-done" title={entry.message}>
                    {entry.message ? "Done (input not deleted)" : "Done"}
                  </span>
                {:else}
                  <span class="status-error" title={entry.message}>{entry.message ?? "Error"}</span>
                {/if}
              </td>
              <td class="col-actions">
                {#if entry.status === "error"}
                  <button class="btn-retry" onclick={() => watcher.retry(entry)}>Retry</button>
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </div>
</div>

<style>
  .view {
    display: flex;
    flex-direction: column;
    flex: 1;
    overflow-y: auto;
    min-height: 0;
  }

  .folder-selector {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    padding: 1rem;
  }

  .field {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
  }

  .field label {
    font-weight: bold;
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .field input {
    flex: 1;
  }

  .path-error {
    margin: 0.5rem 0 0;
    min-height: 1lh;
  }

  .ffmpeg-error {
    margin: 0.25rem 0 0;
    min-height: 1lh;
  }

  .status-badge {
    font-size: 0.85rem;
    color: var(--color-neutral);
    white-space: nowrap;
  }

  .status-badge.active {
    color: var(--color-success);
  }

  .status-badge.waiting {
    color: var(--color-warning);
  }

  .folders-info {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
    padding: 0 1rem 0.75rem;
    flex-shrink: 0;
    flex-wrap: wrap;
  }

  .chip {
    font-size: 0.8rem;
    padding: 0.2rem 0.5rem;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    font-family: monospace;
    color: var(--color-foreground);
    background-color: var(--color-surface);
  }

  .chip:hover:not(:disabled) {
    border-color: var(--color-primary);
  }

  .chip.drop-zone {
    border-style: dashed;
    border-color: var(--color-primary);
  }

  .chip.drop-target {
    border-style: solid;
    color: #ffffff;
    background-color: var(--color-primary);
  }

  .chip:active:not(:disabled) {
    background-color: color-mix(in srgb, var(--color-primary) 15%, var(--color-surface));
  }

  .chip.output {
    color: var(--color-primary);
    border-color: var(--color-primary);
  }

  .log-container {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
    padding: 0 1rem 1rem;
  }

  .log-header {
    display: flex;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }

  .empty-state {
    color: var(--color-neutral);
    font-size: 0.9rem;
    margin: 1rem 0;
  }

  .log-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.9rem;
  }

  .log-table th {
    text-align: left;
    padding: 0.4rem 0.5rem;
    border-bottom: 1px solid var(--color-border);
    font-weight: bold;
    white-space: nowrap;
  }

  .log-table td {
    padding: 0.35rem 0.5rem;
    border-bottom: 1px solid color-mix(in srgb, var(--color-border) 40%, transparent);
    vertical-align: middle;
  }

  .col-filename {
    font-family: monospace;
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .col-operation {
    white-space: nowrap;
  }

  .col-status {
    white-space: nowrap;
  }

  .col-actions {
    width: 1px;
    white-space: nowrap;
  }

  .status-processing {
    color: var(--color-neutral);
  }

  .progress {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-variant-numeric: tabular-nums;
  }

  .progress progress {
    width: 6rem;
    accent-color: var(--color-primary);
  }

  .status-done {
    color: var(--color-success);
  }

  .status-error {
    color: var(--color-destructive);
    max-width: 260px;
    display: inline-block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    vertical-align: bottom;
  }

  .btn-cancel {
    --btn-color: var(--color-destructive);
    font-size: 0.8rem;
    padding: 0.1rem 0.5rem;
  }

  .btn-clear {
    --btn-color: var(--color-neutral);
    font-size: 0.8rem;
    padding: 0.1rem 0.5rem;
  }

  .btn-retry {
    --btn-color: var(--color-neutral);
    font-size: 0.8rem;
    padding: 0.1rem 0.4rem;
  }

  .row-done td {
    opacity: 0.7;
  }
</style>
