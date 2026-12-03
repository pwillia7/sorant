"use client";

import { compactReferenceSlots } from "@/lib/workflows/minimax-common";
import {
  DEFAULT_LOCAL_DIRECTOR,
  LOCAL_DIRECTOR_MODELS,
  type DirectorEngine,
} from "@/lib/workflows/local-director";
import { effectiveWorkflow, TURBO_STRENGTH } from "@/lib/workflows/turbo";
import {
  defaultValuesFor,
  type ParamValue,
  type WorkflowSummary,
} from "@/lib/workflows/types";

/**
 * Remembers the settings for each workflow between sessions.
 *
 * Stored per workflow id, so switching between them and coming back keeps both
 * sets — the same reason they are held separately in memory.
 */

const STORAGE_KEY = "sorant-params";
/**
 * Bumped when a switch's default changes, which is the only way such a change
 * can reach anyone who has already run the app.
 *
 * The maps below are written back in full on every load, not only when
 * something is toggled — so after one visit storage holds an explicit entry for
 * every workflow, and "absent" stops meaning "never chose". A new default would
 * be silently outvoted by a value nobody set. Moving the key retires those
 * entries in one go, at the cost of forgetting deliberate choices once.
 *
 * Only the switches. Params keep their key, because they are what someone
 * actually typed.
 */
const DEFAULTS_VERSION = 3;
/**
 * Which workflows are in each run mode, kept apart from the values rather than
 * as pseudo-params: none of it is something the graph reads, and mixing it in
 * would put keys in the params blob that no param declares.
 *
 * Two keys rather than one blob, because the two are stored differently: turbo
 * is one boolean per workflow, and the patches are a list of the switch ids
 * that were on.
 */
const TURBO_KEY = `sorant-turbo-v${DEFAULTS_VERSION}`;
const PATCHES_KEY = `sorant-patches-v${DEFAULTS_VERSION}`;
/**
 * Whether turbo's low-VRAM path is on. One boolean for the whole app rather
 * than one per workflow, because what it answers is "will this card hold the
 * LoRA the fast way", which is the same answer on every graph.
 */
const LOW_VRAM_KEY = "sorant-low-vram";
/**
 * Which LoRA each content switch is set to, by patch id.
 *
 * One choice for the whole app rather than one per workflow, like the two below:
 * the list is the same list on every graph that offers it, and a LoRA you are
 * working with is the one you are working with whichever workflow you reach for.
 */
const LORA_KEY = "sorant-patch-lora";
/**
 * How strong each LoRA is set, keyed by the *entry's* id — see `strengths` on
 * RunModes for why it is not keyed by the switch.
 */
const STRENGTHS_KEY = "sorant-patch-strengths";
/**
 * Which LoRAs are set to their alternate base, by entry id. Stored the same way
 * and for the same reason as the strengths above and Low VRAM below: which
 * checkpoint fits on this card, and which one has been downloaded, are facts
 * about the machine rather than about any one workflow.
 */
const ALTERNATE_BASE_KEY = "sorant-patch-alternate-base";
/**
 * Which graded trigger phrase each LoRA is set to, by entry id. Unlike the two
 * above this is about the shot rather than the machine — but it is stored the
 * same way, because it belongs to the LoRA and there is one of it per LoRA.
 */
const TIER_KEY = "sorant-patch-tier";

export type StoredModes = Record<string, boolean>;

/**
 * Where the prompt rewrite runs, and which local model it runs on there: an
 * answer about the person's setup, not about any one workflow. See
 * local-director.ts.
 */
const DIRECTOR_ENGINE_KEY = "sorant-director-engine";
const LOCAL_DIRECTOR_KEY = "sorant-local-director";

/**
 * Null until someone chooses. The default is then the local director, as long
 * as the ComfyUI machine has its file — see the studio's `directorEngine` —
 * since it costs nothing and refuses nothing, where a gateway model can do
 * both; but the file is an optional download, and on a machine without it
 * every run would stop at the rewrite.
 */
export function readStoredDirectorEngine(): DirectorEngine | null {
  try {
    const stored = localStorage.getItem(DIRECTOR_ENGINE_KEY);
    return stored === "local" || stored === "gateway" ? stored : null;
  } catch {
    return null;
  }
}

export function writeStoredDirectorEngine(engine: DirectorEngine): void {
  try {
    localStorage.setItem(DIRECTOR_ENGINE_KEY, engine);
  } catch {
    // As elsewhere here — a storage failure costs the preference, nothing more.
  }
}

export function readStoredLocalDirector(): string {
  try {
    const stored = localStorage.getItem(LOCAL_DIRECTOR_KEY);
    // A model since dropped from the list falls back rather than being sent.
    return LOCAL_DIRECTOR_MODELS.some((model) => model.id === stored)
      ? (stored as string)
      : DEFAULT_LOCAL_DIRECTOR;
  } catch {
    return DEFAULT_LOCAL_DIRECTOR;
  }
}

export function writeStoredLocalDirector(id: string): void {
  try {
    localStorage.setItem(LOCAL_DIRECTOR_KEY, id);
  } catch {
    // As above.
  }
}

/**
 * Which gateway model writes the briefs, for every workflow at once. It was a
 * control on each form, and a model that refused a shot on one was then the
 * model on the next, to be found and changed again there. Null until chosen:
 * the studio then takes the one a form was last left on. See `REWRITE_MODEL`.
 */
const REWRITE_MODEL_KEY = "sorant-rewrite-model";

export function readStoredRewriteModel(): string | null {
  try {
    return localStorage.getItem(REWRITE_MODEL_KEY);
  } catch {
    return null;
  }
}

export function writeStoredRewriteModel(id: string): void {
  try {
    localStorage.setItem(REWRITE_MODEL_KEY, id);
  } catch {
    // As above.
  }
}

export function readStoredLowVram(): boolean {
  try {
    return localStorage.getItem(LOW_VRAM_KEY) === "on";
  } catch {
    return false;
  }
}

export function writeStoredLowVram(lowVram: boolean): void {
  try {
    localStorage.setItem(LOW_VRAM_KEY, lowVram ? "on" : "off");
  } catch {
    // As below — a storage failure costs the preference, nothing more.
  }
}

/** Every LoRA every workflow offers, flattened. The list is shared. */
function offeredChoices(workflows: WorkflowSummary[]) {
  return workflows.flatMap((workflow) =>
    workflow.patches.flatMap((patch) => patch.choices?.options ?? []),
  );
}

/**
 * The stored LoRA for each switch that offers a list, falling back to the first
 * offered and dropping an id the list no longer has — a renamed or removed
 * entry would otherwise be sent on the next run.
 */
export function hydrateLora(
  workflows: WorkflowSummary[],
): Record<string, string> {
  const stored = read<string>(LORA_KEY);
  const chosen: Record<string, string> = {};
  for (const workflow of workflows) {
    for (const patch of workflow.patches) {
      const options = patch.choices?.options;
      if (!options?.length) continue;
      const saved = stored[patch.id];
      chosen[patch.id] = options.some((option) => option.id === saved)
        ? saved
        : options[0].id;
    }
  }
  return chosen;
}

export const writeStoredLora = (chosen: Record<string, string>) =>
  write(LORA_KEY, chosen);

/**
 * The stored strength for each LoRA that has one, falling back to what the
 * entry declares and dropping anything stored against a LoRA no longer offered.
 *
 * Out-of-range numbers are kept rather than dropped, and clamped where they are
 * applied — `applyPatch` owns the range, and a value saved under an older one
 * should land at the nearest legal setting rather than silently reset.
 */
export function hydrateStrengths(
  workflows: WorkflowSummary[],
): Record<string, number> {
  const stored = read<number>(STRENGTHS_KEY);
  const strengths: Record<string, number> = {};
  for (const option of offeredChoices(workflows)) {
    if (!option.strength) continue;
    strengths[option.id] =
      typeof stored[option.id] === "number" && Number.isFinite(stored[option.id])
        ? stored[option.id]
        : option.strength.default;
  }
  // The turbo LoRA's, kept beside the content LoRAs' under its own key. Left
  // out until someone has moved it, so the declared default stands until then.
  const turbo = stored[TURBO_STRENGTH];
  if (
    workflows.some((workflow) => workflow.turbo?.strength) &&
    typeof turbo === "number" &&
    Number.isFinite(turbo)
  ) {
    strengths[TURBO_STRENGTH] = turbo;
  }
  return strengths;
}

export const writeStoredStrengths = (strengths: Record<string, number>) =>
  write(STRENGTHS_KEY, strengths);

/**
 * The stored base choice for each LoRA that offers one, defaulting to the
 * recommended base and dropping anything stored against a LoRA that no longer
 * offers a choice.
 */
export function hydrateAlternateBase(
  workflows: WorkflowSummary[],
): Record<string, boolean> {
  const stored = read<boolean>(ALTERNATE_BASE_KEY);
  const chosen: Record<string, boolean> = {};
  for (const option of offeredChoices(workflows)) {
    if (!option.baseAlternate) continue;
    chosen[option.id] = stored[option.id] === true;
  }
  return chosen;
}

export const writeStoredAlternateBase = (chosen: Record<string, boolean>) =>
  write(ALTERNATE_BASE_KEY, chosen);

/**
 * The stored tier for each LoRA that has one, falling back to what the entry
 * declares and dropping an id its list no longer has.
 */
export function hydrateTier(
  workflows: WorkflowSummary[],
): Record<string, string> {
  const stored = read<string>(TIER_KEY);
  const tiers: Record<string, string> = {};
  for (const option of offeredChoices(workflows)) {
    const offered = option.prompt?.tiers;
    if (!offered?.length) continue;
    const saved = stored[option.id];
    tiers[option.id] = offered.some((tier) => tier.id === saved)
      ? saved
      : (offered.find((tier) => tier.id === option.prompt?.defaultTier)?.id ??
        offered[0].id);
  }
  return tiers;
}

export const writeStoredTier = (tiers: Record<string, string>) =>
  write(TIER_KEY, tiers);

function read<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, T>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // As above — a storage failure costs the preference, nothing more.
  }
}

export const writeStoredTurbo = (modes: StoredModes) => write(TURBO_KEY, modes);

/**
 * The stored turbo setting for each workflow, falling back to what the mode
 * declares and ignoring anything stored against a workflow that no longer
 * offers it.
 */
export function hydrateTurbo(workflows: WorkflowSummary[]): StoredModes {
  const stored = read<boolean>(TURBO_KEY);
  const modes: StoredModes = {};
  for (const workflow of workflows) {
    if (!workflow.turbo) continue;
    modes[workflow.id] =
      typeof stored[workflow.id] === "boolean"
        ? stored[workflow.id]
        : workflow.turbo.defaultOn === true;
  }
  return modes;
}

/** Which single-node switches are on, per workflow. */
export type StoredPatches = Record<string, string[]>;

export const writeStoredPatches = (patches: StoredPatches) =>
  write(PATCHES_KEY, patches);

/**
 * The stored patch settings, falling back to whichever switches declare
 * themselves on, and keeping only ids the workflow still offers.
 *
 * A switch removed from a workflow — or renamed, which is the same thing here —
 * would otherwise linger in storage and be sent on the next run, where the
 * server would refuse the whole submission over a switch the form never showed.
 *
 * A stored empty list is a real answer, not a missing one: it is what having
 * turned every switch off looks like, and it has to survive a reload.
 */
export function hydratePatches(workflows: WorkflowSummary[]): StoredPatches {
  const stored = read<string[]>(PATCHES_KEY);
  const patches: StoredPatches = {};
  for (const workflow of workflows) {
    const saved = stored[workflow.id];
    patches[workflow.id] = workflow.patches
      .filter((patch) =>
        Array.isArray(saved) ? saved.includes(patch.id) : patch.defaultOn,
      )
      .map((patch) => patch.id);
  }
  return patches;
}

export type StoredParams = Record<string, Record<string, ParamValue>>;

/**
 * Frame size's default went from 0.5 MP to 1 MP. Params are stored in full, so
 * a 0.5 written before then is almost always the old default rather than a
 * choice; it is dropped once so the new default shows. Any other size stays.
 */
const FRAME_SIZE_MIGRATION_KEY = "sorant-frame-size-1mp";
const FRAME_SIZE_PARAMS = ["megapixels", "image_megapixels"];

function migrateFrameSize(stored: StoredParams): StoredParams {
  if (localStorage.getItem(FRAME_SIZE_MIGRATION_KEY)) return stored;
  for (const values of Object.values(stored)) {
    if (!values || typeof values !== "object") continue;
    for (const id of FRAME_SIZE_PARAMS) if (values[id] === 0.5) delete values[id];
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  localStorage.setItem(FRAME_SIZE_MIGRATION_KEY, "done");
  return stored;
}

export function readStoredParams(): StoredParams {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredParams;
    return parsed && typeof parsed === "object" ? migrateFrameSize(parsed) : {};
  } catch {
    return {};
  }
}

export function writeStoredParams(values: StoredParams): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(values));
  } catch {
    // Storage full or disabled — settings just will not survive a reload.
  }
}

/**
 * Layers stored values over the workflow's defaults.
 *
 * Reading the stored blob directly would be wrong in both directions: a param
 * added since it was written would come back undefined, and a param since
 * removed would linger. Starting from the defaults and only accepting keys the
 * schema still declares keeps a stale blob from breaking the form.
 *
 * The type check guards the other schema change that matters — a control whose
 * kind changed, where the old value would now be nonsense.
 */
export function mergeWithDefaults(
  workflow: WorkflowSummary,
  stored: Record<string, ParamValue> | undefined,
): Record<string, ParamValue> {
  const values = defaultValuesFor(workflow);
  if (!stored) return values;

  for (const param of workflow.params) {
    const saved = stored[param.id];
    if (saved === undefined) continue;
    if (typeof saved !== typeof param.default) continue;
    values[param.id] = saved;
  }

  // On the way in as well as on every change, because a gap already written to
  // storage outlives the change that made it: the form would load straight back
  // into a picture held in a hidden slot and dropped at submit. See
  // `compactReferenceSlots`.
  return clampValues(workflow, compactReferenceSlots(values));
}

/**
 * Pull every number back inside the range its control declares.
 *
 * Ranges are not fixed for the life of a value: turning Turbo on takes the
 * steps slider from 4–60 to 4–8 under a stored 20, and a workflow's own limits
 * can change between releases. An out-of-range value would render as a slider
 * pinned at one end and then be refused by the server on submit, so it is
 * brought in wherever values meet params — on load, and on toggling the mode.
 */
export function clampValues(
  workflow: WorkflowSummary,
  values: Record<string, ParamValue>,
): Record<string, ParamValue> {
  const clamped = { ...values };
  for (const param of workflow.params) {
    if (param.type === "select") {
      // A select's options are no more fixed than a slider's range. The live
      // ComfyUI list decides most of them, and the rewrite picker is narrowed
      // further by which key this browser says it holds — so a stored value can
      // stop being offered between one visit and the next, which happened the
      // day MiniMax retired the free tier of M3.
      //
      // Left alone it renders as a select showing nothing, and submits the
      // value it is not showing. Falling back to the default is the same answer
      // the range clamp gives: land on something legal rather than on nothing.
      const value = clamped[param.id];
      if (
        typeof value === "string" &&
        param.options.length > 0 &&
        !param.options.some((option) => option.value === value)
      ) {
        clamped[param.id] = param.default;
      }
      continue;
    }

    if (param.type !== "slider" && param.type !== "number") continue;
    const value = clamped[param.id];
    if (typeof value !== "number") continue;
    clamped[param.id] = Math.min(param.max, Math.max(param.min, value));
  }
  return clamped;
}

/**
 * Every workflow's values, with anything stored layered on top.
 *
 * Takes the turbo modes because a workflow in turbo is a different set of
 * ranges to merge against — see `clampValues`. The patches are not here because
 * they retune no control; each is a node in the graph and nothing else.
 */
export function hydrateAll(
  workflows: WorkflowSummary[],
  turbo: StoredModes,
): Record<string, Record<string, ParamValue>> {
  const stored = readStoredParams();
  return Object.fromEntries(
    workflows.map((workflow) => {
      // The music video runs in its scene workflow's modes, stored under that
      // workflow's id. See `effectiveWorkflow`.
      const modesFrom =
        workflows.find((other) => other.id === workflow.scenes?.workflow) ?? workflow;
      return [
        workflow.id,
        mergeWithDefaults(
          effectiveWorkflow(workflow, turbo[modesFrom.id], modesFrom),
          stored[workflow.id],
        ),
      ];
    }),
  );
}
