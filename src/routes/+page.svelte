<script lang="ts">
  import OrganizerView from "../lib/components/OrganizerView.svelte";
  import WatcherView from "../lib/components/WatcherView.svelte";
  import CutterView from "../lib/components/CutterView.svelte";
  import UpdateChecker from "../lib/components/UpdateChecker.svelte";
  import { Zoom } from "../lib/states/zoom.svelte";
  import { loadHome } from "../lib/states/home.svelte";
  import { onDestroy } from "svelte";

  void loadHome(); // for ~ in the path fields

  const zoom = new Zoom();
  onDestroy(zoom.cleanup);

  let activeTab = $state<"organizer" | "watcher" | "cutter">("organizer");
</script>

<svelte:window onkeydown={zoom.handleKeydown} />

<UpdateChecker />

<main>
  <div class="tabs" role="tablist">
    <button
      class={["tab", { active: activeTab === "organizer" }]}
      role="tab"
      aria-selected={activeTab === "organizer"}
      onclick={() => (activeTab = "organizer")}
    >
      Organizer
    </button>
    <button
      class={["tab", { active: activeTab === "watcher" }]}
      role="tab"
      aria-selected={activeTab === "watcher"}
      onclick={() => (activeTab = "watcher")}
    >
      Watcher
    </button>
    <button
      class={["tab", { active: activeTab === "cutter" }]}
      role="tab"
      aria-selected={activeTab === "cutter"}
      onclick={() => (activeTab = "cutter")}
    >
      Cutter
    </button>
    {#if zoom.value !== 1}
      <button class="zoom-reset" onclick={() => (zoom.value = 1)}>
        {Math.round(zoom.value * 100)}%
      </button>
    {/if}
  </div>

  <div class={["tab-content", { hidden: activeTab !== "organizer" }]}>
    <OrganizerView />
  </div>
  <div class={["tab-content", { hidden: activeTab !== "watcher" }]}>
    <WatcherView />
  </div>
  <div class={["tab-content", { hidden: activeTab !== "cutter" }]}>
    <CutterView active={activeTab === "cutter"} />
  </div>
</main>

<style>
  main {
    box-sizing: border-box;
    width: 100vw;
    max-width: 100%;
    height: 100vh;
    display: flex;
    flex-direction: column;
  }

  .tabs {
    display: flex;
    border-bottom: 1px solid var(--color-border);
    padding: 0 1rem;
  }

  .tab-content {
    display: contents;
  }

  .tab-content.hidden {
    display: none;
  }

  .tabs button,
  .tabs .tab {
    background: none;
    border: none;
    border-radius: 0;
    border-bottom: 2px solid transparent;
    padding: 0.5rem 1rem;
    font-size: 0.9rem;
    margin-bottom: -1px;
    color: var(--color-foreground);
  }

  .tabs button {
    cursor: pointer;
  }

  .tabs .active {
    border-bottom-color: currentColor;
    font-weight: bold;
  }

  .zoom-reset {
    margin-left: auto;
    font-size: 0.8rem;
    color: var(--color-neutral);
  }
</style>
