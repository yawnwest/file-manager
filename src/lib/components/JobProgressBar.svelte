<script lang="ts">
  import { describeProgress, type JobProgress } from "../utils/progress";

  let { progress }: { progress: JobProgress } = $props();

  const description = $derived(describeProgress(progress, Date.now()));
</script>

<span>
  {#if description.fraction !== null}
    <progress max="1" value={description.fraction}></progress>
  {/if}
  {description.label}
</span>

<style>
  span {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-variant-numeric: tabular-nums;
  }

  progress {
    width: 6rem;
    accent-color: var(--color-primary);
  }
</style>
