<script lang="ts">
  import { Organizer } from "../states/organizer.svelte";
  import { confirm, open } from "@tauri-apps/plugin-dialog";
  import { invoke } from "@tauri-apps/api/core";
  import { onDestroy } from "svelte";
  import { cleanPaste } from "../utils/paste-handlers";
  import ActionPanel from "./ActionPanel.svelte";
  import EntriesTable from "./EntriesTable.svelte";
  import FilterPanel from "./FilterPanel.svelte";
  import Icon from "./Icon.svelte";
  import ProfileBar from "./ProfileBar.svelte";

  const organizer = new Organizer();
  onDestroy(organizer.cleanup);

  async function openFolder() {
    const selected = await open({ directory: true });
    if (selected !== null) {
      organizer.path = selected;
    }
  }

  async function deleteAll() {
    const ok = await confirm(`Move ${organizer.activeCount} of ${organizer.entryCount} entries to the Trash?`, {
      title: "Confirm deletion",
      kind: "warning",
    });
    if (ok) await organizer.deleteAll();
  }

  async function openMoveTarget() {
    const selected = await open({ directory: true });
    if (selected !== null) {
      organizer.moveConfig.targetPath = selected;
    }
  }

  async function moveAll() {
    const ok = await confirm(
      `Move ${organizer.activeCount} of ${organizer.entryCount} entries to "${organizer.moveConfig.targetPath}"?`,
      {
        title: "Confirm move",
        kind: "warning",
      },
    );
    if (ok) await organizer.moveAll();
  }

  async function renameAll() {
    const ok = await confirm(`Rename ${organizer.renameCount} of ${organizer.entryCount} entries?`, {
      title: "Confirm rename",
      kind: "warning",
    });
    if (ok) await organizer.renameAll();
  }

  let writingTags = $state(false);
  let writeTagsResult = $state<{ written: number; unchanged: number; deleted: number } | null>(null);

  $effect(() => {
    void organizer.dir;
    writeTagsResult = null;
  });

  async function writeTaggedFiles() {
    writingTags = true;
    writeTagsResult = null;
    try {
      writeTagsResult = await invoke("write_tagged_files", {
        dir: organizer.dir,
        recursive: organizer.scanConfig.recursive,
      });
    } finally {
      writingTags = false;
    }
  }
</script>

<div class="view">
  <section class="folder-selector">
    <div class="field">
      <label for="folder-input">Folder</label>
      <input
        id="folder-input"
        placeholder="Enter a folder path..."
        bind:value={organizer.path}
        class={{ invalid: !organizer.pathIsValid }}
        aria-invalid={!organizer.pathIsValid || undefined}
        disabled={organizer.isExecuting}
        {@attach cleanPaste}
      />
      <button
        class="icon-btn"
        onclick={openFolder}
        disabled={organizer.isExecuting}
        title="Choose folder …"
        aria-label="Choose folder"
      >
        <Icon name="folder" />
      </button>
      <button
        class="icon-btn"
        title="Reload folder"
        onclick={() => organizer.reload()}
        disabled={organizer.state !== "idle" && organizer.state !== "done" && organizer.state !== "scanning"}
        aria-label="Reload folder"
      >
        <Icon name="reload" />
      </button>
      <label>
        <input type="checkbox" bind:checked={organizer.scanConfig.recursive} disabled={organizer.isExecuting} /> Recursive
      </label>
    </div>
    <p class="error path-error" aria-live="polite">{organizer.pathError}</p>
  </section>

  <ProfileBar {organizer} />

  <FilterPanel
    bind:filters={organizer.filters}
    disabled={organizer.isExecuting}
    lockedExcludeFolders={organizer.action === "move"}
  />

  <ActionPanel
    bind:action={organizer.action}
    {organizer}
    disabled={organizer.isExecuting}
    disabledExecute={!organizer.canExecute}
    onDeleteAll={deleteAll}
    onMoveAll={moveAll}
    onRenameAll={renameAll}
    onOpenMoveTarget={openMoveTarget}
    onWriteTaggedFiles={writeTaggedFiles}
    disabledWrite={!organizer.path || writingTags}
    {writingTags}
    {writeTagsResult}
  />

  <EntriesTable {organizer} action={organizer.action} />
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
</style>
