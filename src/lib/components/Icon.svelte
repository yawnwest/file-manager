<script lang="ts" module>
  /** Line icons on a 24×24 grid, drawn with the current text color */
  const PATHS = {
    folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
    /** Folder with an arrow out of it: show in Finder / Explorer */
    reveal: ["M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5", "M14 3h7v7", "M21 3l-9 9"],
    play: ["M7 4l13 8-13 8z"],
    plus: ["M12 5v14", "M5 12h14"],
    reload: ["M20 12a8 8 0 1 1-2.35-5.65", "M20 4v5h-5"],
    revert: ["M9 14L4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
    save: ["M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M7 3v5h8V3", "M7 21v-7h10v7"],
    saveAs: [
      "M11 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v2",
      "M7 3v5h8V3",
      "M7 21v-7h6",
      "M20 13.5l2.5 2.5-6 6H14v-2.5z",
    ],
    trash: ["M3 6h18", "M8 6V4h8v2", "M5.5 6l1 14a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1l1-14", "M10 11v6", "M14 11v6"],
  } as const;

  export type IconName = keyof typeof PATHS;
</script>

<script lang="ts">
  let { name }: { name: IconName } = $props();
</script>

<svg
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#each PATHS[name] as d (d)}
    <path {d} />
  {/each}
</svg>

<style>
  svg {
    display: block;
    width: 1.15em;
    height: 1.15em;
  }
</style>
