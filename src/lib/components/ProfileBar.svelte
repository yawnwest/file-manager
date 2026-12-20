<script lang="ts">
  import { confirm } from "@tauri-apps/plugin-dialog";
  import { onMount } from "svelte";
  import type { Organizer } from "../states/organizer.svelte";
  import {
    normalizeProfileName,
    PROFILE_SECTIONS,
    profileNameError,
    profileSections,
    relevantSections,
    sameSettings,
    SECTION_LABELS,
    type ProfileSection,
  } from "../states/organizer-profiles";
  import { entryLabel, ProfileStore, type ProfileEntry } from "../states/profiles.svelte";
  import { errMsg } from "../utils/errors";
  import Icon from "./Icon.svelte";

  let { organizer }: { organizer: Organizer } = $props();

  const store = new ProfileStore();

  /** File name of the profile loaded last, "" for none */
  let selected = $state("");
  let busy = $state(false);
  let error = $state("");

  let saveAsOpen = $state(false);
  let newName = $state("");
  let newSections = $state<Record<ProfileSection, boolean>>(allSections(true));
  let nameInput = $state<HTMLInputElement>();

  const selectedEntry = $derived(selected ? store.find(selected) : undefined);
  const selectedProfile = $derived(selectedEntry?.profile ?? undefined);
  const dirty = $derived(
    selectedProfile ? !sameSettings(organizer.toProfile("", profileSections(selectedProfile)), selectedProfile) : false,
  );
  const disabled = $derived(organizer.isExecuting || busy);
  /** Sections that matter for the chosen action; the others cannot be saved */
  const relevant = $derived(relevantSections(organizer.action));
  const chosenSections = $derived(relevant.filter((s) => newSections[s]));
  const newNameError = $derived(profileNameError(newName));

  function allSections(on: boolean): Record<ProfileSection, boolean> {
    return { filters: on, action: on, move: on, rename: on };
  }

  function optionLabel(entry: ProfileEntry): string {
    if (!entry.profile) return `${entryLabel(entry)} (unreadable)`;
    const sections = profileSections(entry.profile).map((s) => SECTION_LABELS[s]);
    return `${entry.profile.name} — ${sections.join(" · ")}`;
  }

  async function run(task: () => Promise<void>) {
    busy = true;
    error = "";
    try {
      await task();
    } catch (e) {
      error = errMsg(e);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void run(() => store.refresh());
  });

  function select(fileName: string) {
    error = "";
    const profile = fileName ? store.find(fileName)?.profile : undefined;
    if (profile) organizer.applyProfile(profile);
    selected = profile ? fileName : "";
  }

  function revert() {
    error = "";
    if (selectedProfile) organizer.applyProfile(selectedProfile);
  }

  function save() {
    const entry = selectedEntry;
    if (!entry?.profile) return;
    const profile = organizer.toProfile(entry.profile.name, profileSections(entry.profile));
    void run(async () => {
      const ok = await confirm(`Overwrite the profile "${entryLabel(entry)}" with the current settings?`, {
        title: "Save profile",
        kind: "warning",
      });
      if (!ok) return;
      await store.save(profile, entry.fileName);
    });
  }

  function openSaveAs() {
    error = "";
    newName = selectedProfile?.name ?? "";
    newSections = allSections(true);
    saveAsOpen = true;
    requestAnimationFrame(() => nameInput?.select());
  }

  function saveAs(event: SubmitEvent) {
    event.preventDefault();
    if (newNameError || chosenSections.length === 0) return;
    const name = normalizeProfileName(newName);
    const profile = organizer.toProfile(name, chosenSections);
    void run(async () => {
      const existing = store.conflict(name);
      if (existing) {
        const ok = await confirm(`Replace the profile "${entryLabel(existing)}"?`, {
          title: "Profile exists",
          kind: "warning",
        });
        if (!ok) return;
      }
      selected = await store.save(profile, existing?.fileName);
      saveAsOpen = false;
    });
  }

  function deleteSelected() {
    const entry = selectedEntry;
    if (!entry) return;
    void run(async () => {
      const ok = await confirm(`Delete the profile "${entryLabel(entry)}"?`, {
        title: "Delete profile",
        kind: "warning",
      });
      if (!ok) return;
      await store.delete(entry.fileName);
      selected = "";
    });
  }
</script>

<section class="profiles">
  <div class="profile-row">
    <label for="profile-select" class="profile-label">Profile</label>
    <select
      id="profile-select"
      value={selectedEntry?.fileName ?? ""}
      onchange={(e) => select(e.currentTarget.value)}
      {disabled}
    >
      <option value="">— None —</option>
      {#each store.entries as entry (entry.fileName)}
        <option value={entry.fileName} disabled={!entry.profile} title={entry.error || undefined}>
          {optionLabel(entry)}
        </option>
      {/each}
    </select>
    <span
      class={["dirty", { changed: dirty }]}
      title={dirty ? "Changed since the profile was loaded or saved" : "No unsaved changes"}
      aria-label={dirty ? "Unsaved changes" : undefined}
      aria-hidden={dirty ? undefined : "true"}
    >
      ●
    </span>
    <button
      class="icon-btn"
      onclick={revert}
      disabled={disabled || !selectedProfile || !dirty}
      title="Revert to the saved profile"
      aria-label="Revert to the saved profile"
    >
      <Icon name="revert" />
    </button>
    <button
      class="icon-btn"
      onclick={save}
      disabled={disabled || !selectedProfile || !dirty}
      title="Save profile"
      aria-label="Save profile"
    >
      <Icon name="save" />
    </button>
    <button
      class="icon-btn"
      onclick={openSaveAs}
      disabled={disabled || saveAsOpen}
      title="Save as new profile …"
      aria-label="Save as new profile"
    >
      <Icon name="saveAs" />
    </button>
    <button
      class="icon-btn btn-danger"
      onclick={deleteSelected}
      disabled={disabled || !selectedEntry}
      title="Delete profile"
      aria-label="Delete profile"
    >
      <Icon name="trash" />
    </button>
  </div>

  {#if saveAsOpen}
    <form class="save-as" onsubmit={saveAs}>
      <div class="profile-row">
        <label for="profile-name">Name</label>
        <input
          id="profile-name"
          bind:this={nameInput}
          bind:value={newName}
          maxlength={120}
          placeholder="Profile name"
          {disabled}
        />
      </div>
      <div class="profile-row">
        <span>Save</span>
        {#each PROFILE_SECTIONS as section (section)}
          {const isRelevant = $derived(relevant.includes(section))}
          <label
            class={["section", { irrelevant: !isRelevant }]}
            title={isRelevant ? undefined : `Not used by the ${organizer.action} action`}
          >
            <input
              type="checkbox"
              checked={isRelevant && newSections[section]}
              onchange={(e) => (newSections[section] = e.currentTarget.checked)}
              disabled={disabled || !isRelevant}
            />
            {SECTION_LABELS[section]}
          </label>
        {/each}
        <span class="spacer"></span>
        <button type="button" onclick={() => (saveAsOpen = false)} disabled={busy}>Cancel</button>
        <button type="submit" disabled={disabled || !!newNameError || chosenSections.length === 0}>Save</button>
      </div>
    </form>
  {/if}

  {#if error}
    <p class="error" aria-live="polite">{error}</p>
  {/if}
</section>

<style>
  .profiles {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    gap: 0.5rem;
    padding: 0 1rem;
  }

  .profile-row {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .profile-label {
    font-weight: bold;
  }

  select,
  input:not([type="checkbox"]) {
    flex: 1 1 14rem;
    min-width: 0;
  }

  .section {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    white-space: nowrap;
  }

  .irrelevant {
    opacity: 0.5;
  }

  .spacer {
    flex: 1;
  }

  .dirty {
    color: var(--color-neutral);
    opacity: 0.35;
    font-size: 0.75rem;
  }

  .dirty.changed {
    color: var(--color-warning);
    opacity: 1;
  }

  .save-as {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    background-color: color-mix(in srgb, var(--color-surface) 80%, var(--color-border));
    border-radius: 8px;
  }

  .btn-danger {
    --btn-color: var(--color-destructive);
  }

  .error {
    margin: 0;
  }
</style>
