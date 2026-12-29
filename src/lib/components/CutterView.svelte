<script lang="ts">
  import { convertFileSrc } from "@tauri-apps/api/core";
  import { message, open } from "@tauri-apps/plugin-dialog";
  import { onDestroy } from "svelte";
  import { VIDEO_EXTENSIONS } from "../constants";
  import { Cutter, type Segment, type SegmentField } from "../states/cutter.svelte";
  import { segmentPath } from "../states/cutter-segments";
  import { errMsg } from "../utils/errors";
  import { cleanPaste } from "../utils/paste-handlers";
  import { describeProgress } from "../utils/progress";
  import { formatTimecode } from "../utils/timecode";
  import Icon from "./Icon.svelte";

  /** Whether the tab is shown; its keys work only then */
  let { active }: { active: boolean } = $props();

  const cutter = new Cutter();
  onDestroy(cutter.cleanup);

  const STEPS = [-10, -1, -0.1, 0.1, 1, 10];
  const FIELDS: SegmentField[] = ["start", "end"];

  let player: HTMLVideoElement | undefined = $state();
  let position = $state(0);
  /** The video the player could not show */
  let unplayable = $state("");
  const playable = $derived(cutter.video !== "" && unplayable !== cutter.video);
  /** Where playing a segment stops */
  let stopAt: number | null = null;

  $effect(() => {
    if (!active) player?.pause();
  });

  async function chooseVideo() {
    const selected = await open({ filters: [{ name: "Videos", extensions: [...VIDEO_EXTENSIONS] }] });
    if (selected === null) return;
    cutter.path = selected;
    await cutter.load();
  }

  async function showFolder() {
    try {
      await cutter.showFolder();
    } catch (e) {
      await message(errMsg(e), { title: "Show folder", kind: "error" });
    }
  }

  function seek(seconds: number) {
    if (!player) return;
    const end = Number.isFinite(player.duration) ? player.duration : seconds;
    position = Math.min(Math.max(seconds, 0), end);
    player.currentTime = position;
  }

  function togglePlay() {
    if (!player) return;
    if (player.paused) player.play().catch(console.error);
    else player.pause();
  }

  function playSegment(range: { start: number; end: number }) {
    if (!player) return;
    seek(range.start);
    stopAt = range.end;
    player.play().catch(console.error);
  }

  /** Follows the position on every frame while playing; `timeupdate` comes only about four times a second. */
  function follow() {
    if (!player || player.paused) return;
    position = player.currentTime;
    if (stopAt !== null && position >= stopAt) {
      seek(stopAt);
      player.pause();
      return;
    }
    requestAnimationFrame(follow);
  }

  function handleTimeKeydown(event: KeyboardEvent, segment: Segment, field: SegmentField) {
    if (event.key === "Enter") {
      commitTime(segment, field);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const size = event.shiftKey ? 10 : 1;
      seek(cutter.step(segment, field, event.key === "ArrowUp" ? size : -size));
    }
  }

  function commitTime(segment: Segment, field: SegmentField) {
    const seconds = cutter.normalize(segment, field);
    if (seconds !== null) seek(seconds);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!active || !cutter.video || cutter.running) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.id === "cut-video") return;

    // letters are never part of a time, so these work in the time fields too
    const key = event.key.toLowerCase();
    if (key === "n" || (playable && (key === "i" || key === "o"))) {
      event.preventDefault();
      if (event.repeat) return;
      if (key === "n") cutter.addSegment();
      else if (key === "i") cutter.setStart(player?.currentTime ?? 0);
      else cutter.setEnd(player?.currentTime ?? 0);
      return;
    }

    if (!playable || target?.closest("input, button, video")) return;
    if (event.key === " ") {
      event.preventDefault();
      togglePlay();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const size = event.shiftKey ? 10 : 1;
      seek((player?.currentTime ?? 0) + (event.key === "ArrowRight" ? size : -size));
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="view">
  <section class="field">
    <label for="cut-video">Video</label>
    <input
      id="cut-video"
      placeholder="Enter the path of a video and press Enter..."
      bind:value={cutter.path}
      onchange={() => cutter.load()}
      onkeydown={(e) => {
        if (e.key === "Enter") void cutter.load();
      }}
      disabled={cutter.running}
      class={{ invalid: cutter.pathError !== "" }}
      aria-invalid={cutter.pathError !== "" || undefined}
      {@attach cleanPaste}
    />
    <button
      class="icon-btn"
      onclick={chooseVideo}
      disabled={cutter.running}
      title="Choose video …"
      aria-label="Choose video"
    >
      <Icon name="folder" />
    </button>
    <button
      class="icon-btn"
      onclick={showFolder}
      disabled={!cutter.video}
      title="Show segments in Finder / Explorer"
      aria-label="Show segments in Finder / Explorer"
    >
      <Icon name="reveal" />
    </button>
  </section>
  <p class="error" aria-live="polite">{cutter.pathError}</p>

  {#if cutter.video}
    {#if playable}
      <!-- svelte-ignore a11y_media_has_caption (the user's own video) -->
      <video
        bind:this={player}
        src={convertFileSrc(cutter.video)}
        controls
        preload="auto"
        onloadedmetadata={() => {
          position = 0;
          // only the sound can be played
          if (player?.videoWidth === 0) unplayable = cutter.video;
        }}
        onerror={() => (unplayable = cutter.video)}
        onplay={follow}
        onpause={() => (stopAt = null)}
        ontimeupdate={() => (position = player?.currentTime ?? 0)}
      ></video>
      <div class="controls">
        {#each STEPS as step (step)}
          {#if step === 0.1}
            <output class="position">{formatTimecode(position)}</output>
          {/if}
          <button class="secondary" onclick={() => seek((player?.currentTime ?? 0) + step)}>
            {step > 0 ? "+" : "−"}{Math.abs(step)} s
          </button>
        {/each}
      </div>
      <div class="controls">
        <button onclick={() => cutter.setStart(player?.currentTime ?? 0)} disabled={cutter.running}>
          Set start (I)
        </button>
        <button onclick={() => cutter.setEnd(player?.currentTime ?? 0)} disabled={cutter.running}>Set end (O)</button>
      </div>
    {:else}
      <p class="hint">This video cannot be previewed here, but it can be cut: enter the times below.</p>
    {/if}

    <table>
      <thead>
        <tr>
          <th>#</th>
          <th>Start</th>
          <th>End</th>
          <th>Length</th>
          <th></th>
          <th class="col-status">Status</th>
        </tr>
      </thead>
      <tbody>
        {#each cutter.segments as segment, index (segment.id)}
          {const check = $derived(cutter.checks[index])}
          <tr
            class={{ selected: segment.id === cutter.activeId }}
            aria-current={segment.id === cutter.activeId || undefined}
            onclick={() => (cutter.activeId = segment.id)}
          >
            <td title={segmentPath(cutter.video, index + 1)}>{index + 1}</td>
            {#each FIELDS as field (field)}
              {const invalid = $derived(field === "start" ? check.startInvalid : check.endInvalid)}
              <td>
                <input
                  class={["time", { invalid }]}
                  aria-label="{field === 'start' ? 'Start' : 'End'} of segment {index + 1}"
                  aria-invalid={invalid || undefined}
                  title={invalid ? check.problem : "e.g. 130 or 1:30 · ↑/↓ 1 s, with Shift 10 s"}
                  placeholder="0:00:00"
                  autocomplete="off"
                  disabled={cutter.running}
                  bind:value={() => segment[field], (text) => cutter.setText(segment, field, text)}
                  onfocus={() => (cutter.activeId = segment.id)}
                  onchange={() => commitTime(segment, field)}
                  onkeydown={(e) => handleTimeKeydown(e, segment, field)}
                />
              </td>
            {/each}
            <td class="length">{check.range ? formatTimecode(check.range.end - check.range.start) : "–"}</td>
            <td>
              <div class="row-actions">
                {#if playable}
                  <button
                    class="icon-btn secondary"
                    onclick={() => check.range && playSegment(check.range)}
                    disabled={!check.range}
                    title="Play segment"
                    aria-label="Play segment {index + 1}"
                  >
                    <Icon name="play" />
                  </button>
                {/if}
                <button
                  class="icon-btn secondary"
                  onclick={(e) => {
                    e.stopPropagation();
                    cutter.removeSegment(segment.id);
                  }}
                  disabled={cutter.running}
                  title="Remove segment"
                  aria-label="Remove segment {index + 1}"
                >
                  <Icon name="trash" />
                </button>
              </div>
            </td>
            <td class="col-status">
              {#if segment.status === "queued"}
                Queued
              {:else if segment.status === "processing"}
                {#if segment.progress}
                  {const progress = $derived(describeProgress(segment.progress, Date.now()))}
                  <progress max="1" value={progress.fraction}></progress>
                  {progress.label}
                {:else}
                  Cutting…
                {/if}
              {:else if segment.status === "done"}
                <span class="done">Done</span>
              {:else if segment.status === "error"}
                <span class="error" title={segment.message}>{segment.message}</span>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>

    <div class="actions">
      <button class="secondary add" onclick={() => cutter.addSegment()} disabled={cutter.running}>
        <Icon name="plus" /> Segment (N)
      </button>
      <label title="Otherwise the video is copied: fast and lossless, but it may start a few seconds early">
        <input type="checkbox" bind:checked={cutter.exact} disabled={cutter.running} />
        Exact cut (slower, re-encodes)
      </label>
      {#if cutter.running}
        <button class="cut cancel" onclick={() => cutter.cancel()}>Cancel</button>
      {:else}
        <button
          class="cut"
          onclick={() => cutter.cut()}
          disabled={!cutter.canCut}
          title={cutter.problem || "Existing segments with the same number are replaced"}
        >
          Cut
        </button>
      {/if}
    </div>
    <p class="error" aria-live="polite">{cutter.error}</p>
  {:else if !cutter.pathError}
    <p class="hint">Choose a video to cut segments out of it.</p>
  {/if}
</div>

<style>
  .view {
    display: flex;
    flex-direction: column;
    flex: 1;
    gap: 0.75rem;
    min-height: 0;
    overflow-y: auto;
    padding: 1rem;
  }

  .view > * {
    flex-shrink: 0;
  }

  p {
    margin: 0;
  }

  p.error:empty {
    display: none;
  }

  .field {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .field label {
    font-weight: bold;
  }

  .field input {
    flex: 1;
  }

  video {
    width: 100%;
    height: 45vh;
    background-color: #000000;
    border-radius: 4px;
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
  }

  .position {
    min-width: 6.5rem;
    text-align: center;
    font-weight: bold;
    font-variant-numeric: tabular-nums;
  }

  .secondary {
    --btn-color: var(--color-neutral);
  }

  .hint {
    color: var(--color-neutral);
    font-size: 0.9rem;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.9rem;
  }

  th {
    text-align: left;
    padding: 0.4rem 0.5rem;
    border-bottom: 1px solid var(--color-border);
  }

  td {
    padding: 0.35rem 0.5rem;
    border-bottom: 1px solid color-mix(in srgb, var(--color-border) 40%, transparent);
  }

  .selected td {
    background-color: color-mix(in srgb, var(--color-primary) 15%, transparent);
  }

  .time {
    width: 6.5rem;
    font-variant-numeric: tabular-nums;
  }

  .length {
    font-variant-numeric: tabular-nums;
  }

  .row-actions {
    display: flex;
    gap: 0.25rem;
  }

  .row-actions button {
    padding: 0.25rem 0.4rem;
  }

  .col-status {
    width: 40%;
    max-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  progress {
    width: 5rem;
    accent-color: var(--color-primary);
  }

  .done {
    color: var(--color-success);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1rem;
  }

  .actions label {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.9rem;
  }

  .add {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .cut {
    margin-left: auto;
    padding: 0.35rem 1.5rem;
    font-weight: bold;
  }

  .cancel {
    --btn-color: var(--color-destructive);
  }
</style>
