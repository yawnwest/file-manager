<script lang="ts">
  import { isVideoPath } from "../constants";
  import type { Organizer } from "../states/organizer.svelte";
  import { SvelteSet } from "svelte/reactivity";

  let {
    organizer,
    action,
  }: {
    organizer: Organizer;
    action: "delete" | "move" | "rename";
  } = $props();

  const ROW_HEIGHT = 30;
  const OVERSCAN = 5;

  let scrollEl: HTMLElement | undefined = $state();
  let scrollTop = $state(0);
  let containerHeight = $state(400);

  $effect(() => {
    if (!scrollEl) return;
    const ro = new ResizeObserver(() => {
      containerHeight = scrollEl!.clientHeight;
    });
    ro.observe(scrollEl);
    containerHeight = scrollEl.clientHeight;
    return () => ro.disconnect();
  });

  function onScroll(e: Event) {
    scrollTop = (e.currentTarget as HTMLElement).scrollTop;
  }

  const virtualState = $derived.by(() => {
    const entries = organizer.entries;
    const version = organizer.durationVersion;
    const total = entries.length;
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const end = Math.min(total, Math.ceil((scrollTop + containerHeight) / ROW_HEIGHT) + OVERSCAN);
    return {
      start,
      offsetTop: start * ROW_HEIGHT,
      offsetBottom: (total - end) * ROW_HEIGHT,
      visible: entries.slice(start, end),
      version,
    };
  });

  const colSpan = $derived(action === "rename" ? 4 : 3);

  $effect(() => {
    if (action !== "rename") return;
    const visible = virtualState.visible;
    if (!organizer.renameConfig.renamePattern.includes("$<length>")) return;
    for (const entry of visible) {
      if (!entry.isFile) continue;
      if (!organizer.durationCache.has(entry.path)) {
        void organizer.ensureDuration(entry);
      }
    }
  });

  let expanded = new SvelteSet<string>();

  function toggleExpand(path: string) {
    if (expanded.has(path)) expanded.delete(path);
    else expanded.add(path);
  }
</script>

<section class="entries">
  <p class="entry-count">
    {#if organizer.state === "scanning"}
      Scanning… {organizer.scanned > 0 ? `${organizer.scanned} entries found` : ""}
    {:else if action === "rename"}
      {organizer.renameCount} of {organizer.entryCount} matching
    {:else}
      {organizer.activeCount} of {organizer.entryCount} entries
    {/if}
  </p>
  <div class="scroll-container" bind:this={scrollEl} onscroll={onScroll}>
    <table>
      <thead>
        <tr>
          <th class="col-ignore" scope="col">Ignore</th>
          <th scope="col">Path</th>
          {#if action === "rename"}<th scope="col">New name</th>{/if}
          <th class="col-status" scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {#if virtualState.offsetTop > 0}
          <tr class="spacer" style="height: {virtualState.offsetTop}px"><td colspan={colSpan}></td></tr>
        {/if}
        {#each virtualState.visible as entry, i (entry.path + organizer.durationVersion)}
          {const cachedDuration = $derived(action === "rename" ? organizer.durationCache.get(entry.path) : undefined)}
          {const newName = $derived(action === "rename" ? organizer.previewName(entry, cachedDuration) : null)}
          {const isExpanded = $derived(expanded.has(entry.path))}
          {const isVideo = $derived(isVideoPath(entry.path))}
          <tr class={{ ignored: entry.ignored, even: (virtualState.start + i) % 2 === 1 }}>
            <td class="col-ignore"><input type="checkbox" bind:checked={entry.ignored} /></td>
            <td
              class="col-path"
              onclick={() => toggleExpand(entry.path)}
              onkeydown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  toggleExpand(entry.path);
                }
              }}
              role="button"
              tabindex="0"
            >
              <span class={["expand-chevron", { expanded: isExpanded }]}>›</span>
              {entry.isFile ? "📄" : "📁"}
              {entry.path}
            </td>
            {#if action === "rename"}
              <td class="col-new-name">
                {#if newName !== null}
                  <span class="new-name">{newName}</span>
                {:else}
                  {#if organizer.renameConfig.renamePattern.includes("$<length>")}
                    {#if !entry.isFile}
                      <span class="no-match">Length placeholder only available for video files</span>
                    {:else if !isVideo}
                      <span class="no-match">Length placeholder only available for video files</span>
                    {:else if !organizer.durationCache.has(entry.path)}
                      <span class="no-match">Loading duration…</span>
                    {:else}
                      <span class="no-match">Duration unavailable</span>
                    {/if}
                  {:else}
                    <span class="no-match">Does not match pattern</span>
                  {/if}
                {/if}
              </td>
            {/if}
            <td
              class="col-status"
              onclick={() => toggleExpand(entry.path)}
              onkeydown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  toggleExpand(entry.path);
                }
              }}
              role="button"
              tabindex="0"
            >
              {#if entry.status?.ok === true}
                <span class="status-ok">
                  {action === "rename" ? "Renamed" : action === "move" ? "Moved" : "Deleted"}
                </span>
              {:else if entry.status?.ok === false}
                <span class="status-error">Failed</span>
              {/if}
            </td>
          </tr>
          {#if isExpanded}
            <tr class={["detail-row", { even: (virtualState.start + i) % 2 === 1 }]}>
              <td></td>
              <td colspan={colSpan - 1} class="detail-cell">
                <div class="detail-path">{entry.path}</div>
                {#if entry.status?.ok === false}
                  <div class="detail-error">{entry.status.message}</div>
                {/if}
              </td>
            </tr>
          {/if}
        {/each}
        {#if virtualState.offsetBottom > 0}
          <tr class="spacer" style="height: {virtualState.offsetBottom}px"><td colspan={colSpan}></td></tr>
        {/if}
      </tbody>
    </table>
  </div>
</section>

<style>
  .entry-count {
    margin: 1rem 0;
    font-size: 0.85em;
    color: color-mix(in srgb, var(--color-foreground) 60%, transparent);
  }

  .entries {
    padding: 0 1rem;
    display: flex;
    flex-direction: column;
    flex: 1;
    overflow: hidden;
    min-height: 150px;
  }

  .scroll-container {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
  }

  table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
  }

  thead {
    position: sticky;
    top: 0;
    background-color: var(--color-background);
    z-index: 1;
  }

  table th {
    text-align: left;
    padding: 0.25rem 0.5rem;
    border-bottom: 1px solid var(--color-border);
  }

  table td {
    padding: 0.2rem 0.5rem;
    vertical-align: middle;
    overflow: hidden;
  }

  table tbody tr.even {
    background-color: color-mix(in srgb, var(--color-surface) 95%, var(--color-foreground));
  }

  .spacer td {
    padding: 0;
  }

  .col-ignore {
    width: 4rem;
    text-align: center;
  }

  tr.ignored td {
    opacity: 0.4;
  }

  .col-path {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
    user-select: none;
  }

  .expand-chevron {
    display: inline-block;
    transition: transform 0.15s;
    font-style: normal;
    color: color-mix(in srgb, var(--color-foreground) 40%, transparent);
  }

  .expand-chevron.expanded {
    transform: rotate(90deg);
  }

  .detail-row td {
    padding-top: 0;
  }

  .detail-cell {
    padding-bottom: 0.5rem;
    word-break: break-all;
    white-space: normal;
  }

  .detail-path {
    font-size: 0.85em;
    color: color-mix(in srgb, var(--color-foreground) 70%, transparent);
    font-family: monospace;
  }

  .detail-error {
    font-size: 0.85em;
    color: var(--color-destructive);
    margin-top: 0.2rem;
  }

  .col-new-name {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .no-match {
    color: color-mix(in srgb, var(--color-foreground) 35%, transparent);
  }

  .col-status {
    width: 10rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  td.col-status {
    cursor: pointer;
    user-select: none;
  }

  .status-ok {
    color: var(--color-success);
  }

  .status-error {
    color: var(--color-destructive);
  }
</style>
