import { errMsg } from "../utils/errors";
import type { Organizer } from "./organizer.svelte";
import {
  normalizeProfileName,
  profileNameError,
  profileSections,
  relevantSections,
  sameSettings,
  type Profile,
  type ProfileSection,
} from "./organizer-profiles";
import { entryLabel, ProfileStore, type ProfileEntry } from "./profiles.svelte";

/** Asks the user to confirm `message`; resolves to their answer. */
export type ConfirmFn = (message: string, title: string) => Promise<boolean>;

/** The profile bar's state: which profile is loaded, and saving, loading and deleting profiles. */
export class ProfileSelection {
  readonly store: ProfileStore;
  private readonly organizer: Organizer;
  private readonly confirm: ConfirmFn;

  /** File name of the profile loaded last, "" for none */
  private _selected = $state("");
  private _busy = $state(false);
  private _error = $state("");

  readonly selectedEntry: ProfileEntry | undefined;
  readonly selectedProfile: Profile | undefined;
  /** The settings differ from the loaded profile in one of its sections */
  readonly dirty: boolean;
  readonly disabled: boolean;
  /** Sections that matter for the chosen action; the others cannot be saved */
  readonly relevant: ProfileSection[];

  constructor(organizer: Organizer, confirm: ConfirmFn, store: ProfileStore = new ProfileStore()) {
    this.organizer = organizer;
    this.confirm = confirm;
    this.store = store;
    this.selectedEntry = $derived(this._selected ? store.find(this._selected) : undefined);
    this.selectedProfile = $derived(this.selectedEntry?.profile ?? undefined);
    this.dirty = $derived.by(() => {
      const profile = this.selectedProfile;
      if (!profile) return false;
      return !sameSettings(organizer.toProfile("", profileSections(profile)), profile);
    });
    this.disabled = $derived(organizer.isExecuting || this._busy);
    this.relevant = $derived(relevantSections(organizer.action));
  }

  /** A profile is being read, written or deleted */
  get busy() {
    return this._busy;
  }

  get error() {
    return this._error;
  }

  private async _run(task: () => Promise<void>) {
    this._busy = true;
    this._error = "";
    try {
      await task();
    } catch (e) {
      this._error = errMsg(e);
    } finally {
      this._busy = false;
    }
  }

  refresh(): Promise<void> {
    return this._run(() => this.store.refresh());
  }

  /** Loads the profile in `fileName` into the organizer; "" or an unreadable profile only deselects. */
  select(fileName: string) {
    if (this.disabled) return;
    this._error = "";
    const profile = fileName ? this.store.find(fileName)?.profile : undefined;
    if (profile) this.organizer.applyProfile(profile);
    this._selected = profile ? fileName : "";
  }

  /** Sets the loaded profile's sections back to their saved values. */
  revert() {
    if (this.disabled || !this.selectedProfile) return;
    this._error = "";
    this.organizer.applyProfile(this.selectedProfile);
  }

  /** Overwrites the loaded profile with the current settings of its sections, after asking. */
  save(): Promise<void> {
    const entry = this.selectedEntry;
    if (this.disabled || !entry?.profile) return Promise.resolve();
    const profile = this.organizer.toProfile(entry.profile.name, profileSections(entry.profile));
    return this._run(async () => {
      if (
        !(await this.confirm(`Overwrite the profile "${entryLabel(entry)}" with the current settings?`, "Save profile"))
      )
        return;
      await this.store.save(profile, entry.fileName);
    });
  }

  /**
   * Saves the current settings of `sections` (those relevant to the chosen action) as a profile named `name`,
   * asking before it replaces one. Resolves to whether it was saved; the saved profile is then the loaded one.
   */
  async saveAs(name: string, sections: readonly ProfileSection[]): Promise<boolean> {
    const chosen = this.relevant.filter((s) => sections.includes(s));
    if (this.disabled || profileNameError(name) || chosen.length === 0) return false;
    const normalized = normalizeProfileName(name);
    const profile = this.organizer.toProfile(normalized, chosen);
    let saved = false;
    await this._run(async () => {
      const existing = this.store.conflict(normalized);
      if (existing && !(await this.confirm(`Replace the profile "${entryLabel(existing)}"?`, "Profile exists"))) {
        return;
      }
      this._selected = await this.store.save(profile, existing?.fileName);
      saved = true;
    });
    return saved;
  }

  /** Deletes the loaded profile's file, after asking. The settings stay as they are. */
  delete(): Promise<void> {
    const entry = this.selectedEntry;
    if (this.disabled || !entry) return Promise.resolve();
    return this._run(async () => {
      if (!(await this.confirm(`Delete the profile "${entryLabel(entry)}"?`, "Delete profile"))) return;
      await this.store.delete(entry.fileName);
      this._selected = "";
    });
  }
}
