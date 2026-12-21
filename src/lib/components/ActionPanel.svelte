<script lang="ts">
  import type { Organizer } from "../states/organizer.svelte";
  import { LENGTH_PLACEHOLDER } from "../states/organizer-rename";
  import { matchPatternSnippets } from "./action-panel-snippets";
  import Icon from "./Icon.svelte";

  let {
    organizer,
    onDeleteAll,
    onMoveAll,
    onRenameAll,
    onOpenMoveTarget,
    onWriteTaggedFiles,
    writingTags,
    writeTagsResult,
  }: {
    organizer: Organizer;
    onDeleteAll: () => void;
    onMoveAll: () => void;
    onRenameAll: () => void;
    onOpenMoveTarget: () => void;
    onWriteTaggedFiles: () => void;
    writingTags: boolean;
    writeTagsResult: { written: number; unchanged: number; deleted: number } | null;
  } = $props();

  /** The settings cannot change while an operation runs */
  const disabled = $derived(organizer.isExecuting);
  /** Operations need a settled list (see Organizer.canExecute) */
  const disabledExecute = $derived(!organizer.canExecute);
  const disabledWrite = $derived(!organizer.path || writingTags);

  const IS_MACOS = navigator.userAgent.includes("Mac OS X");

  let matchPatternInput = $state<HTMLInputElement>();
  let renamePatternInput = $state<HTMLInputElement>();

  const matchGroups = $derived(
    [...(organizer.renameConfig.matchPattern ?? "").matchAll(/\(\?<(\w+)>/g)].map((m) => m[1]),
  );

  function insertAt(input: HTMLInputElement, get: () => string, set: (v: string) => void, snippet: string) {
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? 0;
    const value = get() ?? "";
    set(value.slice(0, start) + snippet + value.slice(end));
    input.focus();
    const pos = start + snippet.length;
    requestAnimationFrame(() => input.setSelectionRange(pos, pos));
  }

  function insertSnippet(input: HTMLInputElement | undefined, target: "match" | "rename", snippet: string) {
    if (!input) return;
    const get =
      target === "match" ? () => organizer.renameConfig.matchPattern : () => organizer.renameConfig.renamePattern;
    const set =
      target === "match"
        ? (value: string) => (organizer.renameConfig.matchPattern = value)
        : (value: string) => (organizer.renameConfig.renamePattern = value);
    insertAt(input, get, set, snippet);
  }

  const renamePatternSnippets = ["$<filename>", LENGTH_PLACEHOLDER];
</script>

<section class="action-config">
  <div class="action-row">
    <label>
      <input type="radio" bind:group={organizer.action} value="delete" {disabled} /> Delete
    </label>
    <label>
      <input type="radio" bind:group={organizer.action} value="move" {disabled} /> Move
    </label>
    <label>
      <input type="radio" bind:group={organizer.action} value="rename" {disabled} /> Rename
    </label>
  </div>
  {#if organizer.action === "delete"}
    <div class="action-execute">
      <button class="btn-danger" onclick={onDeleteAll} disabled={disabledExecute || organizer.activeCount === 0}>
        Delete all
      </button>
    </div>
  {:else if organizer.action === "move"}
    <div class="action-options">
      <div class="field">
        <label for="move-target">Target</label>
        <input
          id="move-target"
          placeholder="Enter a target folder path..."
          bind:value={organizer.moveConfig.targetPath}
          class={{ invalid: organizer.moveConfig.targetPath && !organizer.moveTargetIsValid }}
          {disabled}
        />
        <button
          class="icon-btn"
          onclick={onOpenMoveTarget}
          {disabled}
          title="Choose target folder …"
          aria-label="Choose target folder"
        >
          <Icon name="folder" />
        </button>
      </div>
    </div>
    {#if organizer.moveTargetError}
      <p class="error">{organizer.moveTargetError}</p>
    {/if}
    <div class="action-execute">
      <button
        onclick={onMoveAll}
        disabled={disabledExecute ||
          organizer.activeCount === 0 ||
          !organizer.moveTargetIsValid ||
          !organizer.moveConfig.targetPath}
      >
        Move all
      </button>
    </div>
  {:else if organizer.action === "rename"}
    <div class="action-options">
      <div class="field-group">
        <div class="field">
          <label for="rename-match-pattern">Match pattern</label>
          <input
            id="rename-match-pattern"
            placeholder="(?<number>\d\d)\..*"
            {disabled}
            bind:this={matchPatternInput}
            bind:value={organizer.renameConfig.matchPattern}
          />
        </div>
        <div class="snippets">
          {#each matchPatternSnippets as snippet (snippet.label)}
            <button class="snippet" {disabled} onclick={() => insertSnippet(matchPatternInput, "match", snippet.value)}>
              {snippet.label}
            </button>
          {/each}
        </div>
      </div>
      <div class="field-group">
        <div class="field">
          <label for="rename-pattern">Rename to</label>
          <input
            id="rename-pattern"
            placeholder="$<number>.new name"
            {disabled}
            bind:this={renamePatternInput}
            bind:value={organizer.renameConfig.renamePattern}
          />
        </div>
        <div class="snippets">
          {#each renamePatternSnippets as snippet (snippet)}
            <button class="snippet" {disabled} onclick={() => insertSnippet(renamePatternInput, "rename", snippet)}>
              {snippet}
            </button>
          {/each}
          {#each matchGroups as group (group)}
            <button
              class="snippet"
              {disabled}
              onclick={() =>
                insertAt(
                  renamePatternInput!,
                  () => organizer.renameConfig.renamePattern,
                  (v) => (organizer.renameConfig.renamePattern = v),
                  `$<${group}>`,
                )}
            >
              {`$<${group}>`}
            </button>
          {/each}
        </div>
      </div>
    </div>
    {#if organizer.renamePatternError}
      <p class="error">{organizer.renamePatternError}</p>
    {/if}
    <div class="action-execute">
      <button
        onclick={onRenameAll}
        disabled={disabledExecute || organizer.renameCount === 0 || organizer.durationLoading}
      >
        Rename all
      </button>
    </div>
  {/if}

  {#if IS_MACOS}
    <hr class="tool-divider" />
    <div class="tool-row">
      <button onclick={onWriteTaggedFiles} disabled={disabledWrite}>
        {writingTags ? "Writing…" : "Write tagged-files.txt"}
      </button>
      {#if writeTagsResult !== null}
        <span class="tool-result">
          {writeTagsResult.written} written, {writeTagsResult.unchanged} unchanged{writeTagsResult.deleted
            ? `, ${writeTagsResult.deleted} deleted`
            : ""}
        </span>
      {/if}
    </div>
  {/if}
</section>

<style>
  .field {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
    flex: 1 0 14rem;
  }

  input:not([type="checkbox"]):not([type="radio"]) {
    flex: 1;
  }

  .field-group {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    flex: 1 0 14rem;
  }

  .field-group .field {
    flex: unset;
  }

  .snippets {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
  }

  .snippet {
    font-size: 0.75rem;
    padding: 0.1rem 0.4rem;
    font-family: monospace;
    cursor: pointer;
    --btn-color: var(--color-neutral);
  }

  .btn-danger {
    --btn-color: var(--color-destructive);
  }

  .action-config {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    gap: 0.75rem;
    margin: 0.75rem 1rem;
    padding: 0.75rem 1rem;
    background-color: color-mix(in srgb, var(--color-surface) 80%, var(--color-border));
    border-radius: 8px;
  }

  .action-row {
    display: flex;
    flex-direction: row;
    gap: 1rem;
    align-items: center;
  }

  .action-row label,
  .action-options label {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .action-options {
    display: flex;
    flex-direction: row;
    align-items: flex-start;
    gap: 0.75rem;
    flex-wrap: wrap;
  }

  .action-execute {
    display: flex;
    justify-content: flex-end;
  }

  .tool-divider {
    border: none;
    border-top: 1px solid var(--color-border);
    margin: 0;
  }

  .tool-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .tool-result {
    font-size: 0.875rem;
    opacity: 0.7;
  }
</style>
