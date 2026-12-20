<script lang="ts">
  import { confirm } from "@tauri-apps/plugin-dialog";
  import { onMount } from "svelte";
  import type { Organizer } from "../states/organizer.svelte";
  import {
    PROFILE_SECTIONS,
    profileNameError,
    profileSections,
    SECTION_LABELS,
    type ProfileSection,
  } from "../states/organizer-profiles";
  import { ProfileSelection } from "../states/profile-selection.svelte";
  import { entryLabel, type ProfileEntry } from "../states/profiles.svelte";
  import Icon from "./Icon.svelte";

  let { organizer }: { organizer: Organizer } = $props();

  // The organizer is created once per view and never swapped
  // svelte-ignore state_referenced_locally
  const profiles = new ProfileSelection(organizer, (message, title) => confirm(message, { title, kind: "warning" }));

  let saveAsOpen = $state(false);
  let newName = $state("");
  let newSections = $state<Record<ProfileSection, boolean>>(allSections(true));
  let nameInput = $state<HTMLInputElement>();

  const chosenSections = $derived(profiles.relevant.filter((s) => newSections[s]));
  const newNameError = $derived(profileNameError(newName));

  function allSections(on: boolean): Record<ProfileSection, boolean> {
    return { filters: on, action: on, move: on, rename: on };
  }

  function optionLabel(entry: ProfileEntry): string {
    if (!entry.profile) return `${entryLabel(entry)} (unreadable)`;
    const sections = profileSections(entry.profile).map((s) => SECTION_LABELS[s]);
    return `${entry.profile.name} — ${sections.join(" · ")}`;
  }

  onMount(() => {
    void profiles.refresh();
  });

  function openSaveAs() {
    newName = profiles.selectedProfile?.name ?? "";
    newSections = allSections(true);
    saveAsOpen = true;
    requestAnimationFrame(() => nameInput?.select());
  }

  async function saveAs(event: SubmitEvent) {
    event.preventDefault();
    if (await profiles.saveAs(newName, chosenSections)) saveAsOpen = false;
  }
</script>

<section class="profiles">
  <div class="profile-row">
    <label for="profile-select" class="profile-label">Profile</label>
    <select
      id="profile-select"
      value={profiles.selectedEntry?.fileName ?? ""}
      onchange={(e) => profiles.select(e.currentTarget.value)}
      disabled={profiles.disabled}
    >
      <option value="">— None —</option>
      {#each profiles.store.entries as entry (entry.fileName)}
        <option value={entry.fileName} disabled={!entry.profile} title={entry.error || undefined}>
          {optionLabel(entry)}
        </option>
      {/each}
    </select>
    <span
      class={["dirty", { changed: profiles.dirty }]}
      title={profiles.dirty ? "Changed since the profile was loaded or saved" : "No unsaved changes"}
      aria-label={profiles.dirty ? "Unsaved changes" : undefined}
      aria-hidden={profiles.dirty ? undefined : "true"}
    >
      ●
    </span>
    <button
      class="icon-btn"
      onclick={() => profiles.revert()}
      disabled={profiles.disabled || !profiles.selectedProfile || !profiles.dirty}
      title="Revert to the saved profile"
      aria-label="Revert to the saved profile"
    >
      <Icon name="revert" />
    </button>
    <button
      class="icon-btn"
      onclick={() => profiles.save()}
      disabled={profiles.disabled || !profiles.selectedProfile || !profiles.dirty}
      title="Save profile"
      aria-label="Save profile"
    >
      <Icon name="save" />
    </button>
    <button
      class="icon-btn"
      onclick={openSaveAs}
      disabled={profiles.disabled || saveAsOpen}
      title="Save as new profile …"
      aria-label="Save as new profile"
    >
      <Icon name="saveAs" />
    </button>
    <button
      class="icon-btn btn-danger"
      onclick={() => profiles.delete()}
      disabled={profiles.disabled || !profiles.selectedEntry}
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
          disabled={profiles.disabled}
        />
      </div>
      <div class="profile-row">
        <span>Save</span>
        {#each PROFILE_SECTIONS as section (section)}
          {const isRelevant = $derived(profiles.relevant.includes(section))}
          <label
            class={["section", { irrelevant: !isRelevant }]}
            title={isRelevant ? undefined : `Not used by the ${organizer.action} action`}
          >
            <input
              type="checkbox"
              checked={isRelevant && newSections[section]}
              onchange={(e) => (newSections[section] = e.currentTarget.checked)}
              disabled={profiles.disabled || !isRelevant}
            />
            {SECTION_LABELS[section]}
          </label>
        {/each}
        <span class="spacer"></span>
        <button type="button" onclick={() => (saveAsOpen = false)} disabled={profiles.busy}>Cancel</button>
        <button type="submit" disabled={profiles.disabled || !!newNameError || chosenSections.length === 0}>
          Save
        </button>
      </div>
    </form>
  {/if}

  {#if profiles.error}
    <p class="error" aria-live="polite">{profiles.error}</p>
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
