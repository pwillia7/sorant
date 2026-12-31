import type { DirectorBypass } from "./director";
import { effectiveSeconds } from "./h3-spec";
import { LENGTH_RULES } from "./minimax-directors";
import type { SpliceId } from "./model-chain";
import type { PatchChoice, PatchDef } from "./patches";
import { shotPlanBlock } from "./shot-plan";
import type { StepSampler } from "./step-sampler";
import type { TurboSpec } from "./turbo";
import { isSet } from "./types";
import type {
  ImageParam,
  ParamCondition,
  ParamDef,
  ParamPin,
  ParamTarget,
  ParamValue,
  SelectParam,
} from "./types";

/**
 * Shared pieces of the MiniMax H3 graphs.
 *
 * The exports use the same node *types* for sampling, timing and encoding but
 * different node *ids* — the text/image graphs come from a flattened subgraph
 * ("105:9"), the reference graphs do not ("124"). So the builders take an id
 * map rather than assuming a naming scheme.
 *
 * This is the full catalogue; each builder asks for the slice it actually
 * writes to. That matters because not every graph has every node — the remix
 * graph derives its length from the source clip, so it has no duration node
 * and no frame-count expression, and declares its ids with those omitted.
 */
export interface MinimaxNodeIds {
  /** Where the prompt text is written. Sometimes the video node, sometimes a
   *  PrimitiveStringMultiline feeding it. */
  prompt: { node: string; input: string };
  /**
   * The gateway node running the rewrite — `VercelAIGatewayGenerateText`, or
   * `VercelAIGatewayDescribeImage` on the graphs that show it a picture. Its
   * `system_prompt` is a plain string input on both, which is what lets the
   * length of the clip be written into the director's instructions the same way
   * any other value is written into the graph. See rewrite-model.ts.
   */
  director: string;
  /** PrimitiveFloat holding the duration in seconds. */
  duration: string;
  /** RandomNoise. */
  noise: string;
  /** BasicScheduler. */
  scheduler: string;
}

// The frame maths, shared with gmbot (h3-spec.ts).
export { effectiveSeconds, FPS, FRAME_EXPRESSION } from "./h3-spec";

export function promptParam(
  ids: Pick<MinimaxNodeIds, "prompt">,
  defaultPrompt: string,
  help: string,
  rows = 10,
  /**
   * The target this writes, for a graph where something else writes it too.
   * Built here for every graph where nothing does — see `promptTarget`, and
   * minimax-h3-ref.ts for the one that passes its own.
   */
  target: ParamTarget = promptTarget(ids),
): ParamDef {
  return {
    id: "prompt",
    label: "Prompt",
    type: "textarea",
    rows,
    default: defaultPrompt,
    placeholder: "Describe the action, the camera, and the audio.",
    maxLength: 8000,
    help,
    group: "Prompt",
    targets: [target],
  };
}

/**
 * A block appended to the text the model is given, derived from the whole
 * submission. Returns "" when it has nothing to add, which is how one opts out.
 *
 * The same shape as `DirectorAppendix` and deliberately not the same type: that
 * one writes instructions *about* the video for a model that is being asked to
 * write a prompt, this one is part of the prompt itself and is read by the video
 * model. A block that ended up on the wrong one of the two would be addressed to
 * the wrong reader.
 */
export type PromptAppendix = (values: Record<string, ParamValue>) => string;

/**
 * The one target every control that adds to the prompt text writes.
 *
 * The same rule as `directorTarget`, for the same reason: a target write is an
 * assignment, so contributors cannot each append their own piece — the last one
 * would win with only its own. Every one of them writes the whole text instead,
 * assembled from the complete submission, which makes the order they run in
 * irrelevant.
 *
 * This is the text the *video model* reads, not the director's brief, and that
 * is what makes it the place a track's words belong. With the director on, this
 * is what it is asked to expand; with **Send my prompt as written** on, the
 * director is not in the graph at all and this string is handed to H3 unchanged
 * — so anything that only reached the model through the rewrite would silently
 * vanish for exactly the people who chose to write the format themselves.
 */
export function promptTarget(
  ids: Pick<MinimaxNodeIds, "prompt">,
  appendices: PromptAppendix[] = [],
): ParamTarget {
  return {
    node: ids.prompt.node,
    input: ids.prompt.input,
    transform: (_value, values) => assemblePrompt(values, appendices),
  };
}

/**
 * What the user typed, then whatever the submission adds to it.
 *
 * The prompt is found by id rather than taken from the `value` the transform is
 * handed, on the same grounds as `lengthBlock`: every contributor writes this
 * target, so `value` is whichever control is being written at the time. Reading
 * the same id however this is reached is what makes them agree.
 *
 * With no appendix it returns exactly what was typed, whitespace and all —
 * byte-identical to the plain write this replaced on every graph that has none.
 */
function assemblePrompt(
  values: Record<string, ParamValue>,
  appendices: PromptAppendix[],
): string {
  const text = String(values.prompt ?? "");
  const blocks = appendices
    .map((appendix) => appendix(values).trim())
    .filter(Boolean);
  if (blocks.length === 0) return text;
  return [text.trim(), ...blocks].filter(Boolean).join("\n\n");
}

/**
 * The id every graph's bypass switch uses. One id rather than one per workflow
 * so the answer travels with the rest of the form: someone who writes their own
 * prompts keeps the switch where they left it when they change workflow, the
 * same way the prompt itself is remembered.
 */
export const LITERAL_PROMPT = "literal_prompt";

/**
 * The switch that takes the prompt-rewrite stage out of the run — see
 * director.ts, which does the unwiring, and `directorBypassFor` below, which is
 * what a workflow declares to get it.
 *
 * It writes no node input at all, which no other control here does. The whole
 * effect is structural: with it on, the node this would have written to is not
 * in the queued graph. `validateWorkflow` knows about the exception and allows
 * it for this param and no other.
 *
 * Sits with the prompt rather than beside the Turbo switch, because it is about
 * what this particular prompt is — already in the model's format, or a line to
 * be expanded into it — rather than about how the run is made.
 */
export function literalPromptParam({
  label = "Send my prompt as written",
  help = "Skips the rewrite: the model gets exactly what is in the box, and nothing is sent to a language model. You are writing the model's own format then, not a brief for it.",
  group = "Prompt",
}: { label?: string; help?: string; group?: string } = {}): ParamDef {
  return {
    id: LITERAL_PROMPT,
    label,
    type: "toggle",
    default: false,
    help,
    group,
    targets: [],
  };
}

/** What a graph declares to offer the switch above. */
export function directorBypassFor(
  ids: Pick<MinimaxNodeIds, "director" | "prompt">,
): DirectorBypass {
  return {
    param: LITERAL_PROMPT,
    node: ids.director,
    prompt: { node: ids.prompt.node },
  };
}

/**
 * How polished the director makes the picture sound.
 *
 * H3 renders what it is told about light and colour literally, and the turbo
 * LoRA already reads punchier than a standard take — deeper contrast, hotter
 * highlights, more saturation (Sogni's same-seed comparison). A director that
 * opens every prompt with "cinematic" and reaches for dramatic lighting stacks
 * on top of that, and the result is the glossy, over-contrasted look people
 * recognise as AI video. Natural is the default because it is the one that has
 * to be asked for; Cinematic is the director as it was before this existed.
 */
export const LOOK_PARAM = "look";

const LOOKS: Record<string, { label: string; block: string }> = {
  natural: {
    label: "Natural",
    block: `LOOK

Aim for footage that looks photographed, not rendered. In the style statement, write "Live-action, naturalistic" — or the medium the user asked for — in place of "cinematic".

Describe light the way it would actually fall in that place: daylight, overcast sky, window light, practical lamps, available light. Keep contrast gentle and shadows open, colour true to life and slightly muted rather than vivid, and skin with its natural texture. Where a picture or reference fixes the look, keep its grade as it is rather than pushing it further.

Do not ask for dramatic or high-contrast lighting, rim light, glow, bloom, lens flare, volumetric light, saturated or vivid colour, a teal-and-orange grade, or a glossy, polished finish. If the user names a style, a grade or a lighting setup, theirs wins.`,
  },
  cinematic: { label: "Cinematic", block: "" },
};

export const DEFAULT_LOOK = "natural";

/**
 * The look's instruction to the director, or nothing for Cinematic.
 *
 * A picture set to Style only replaces either. Natural's "Live-action,
 * naturalistic" over a cel-shaded or painted style picture told the director
 * to write the opposite of the one thing that picture is there for.
 */
export const lookBlock: DirectorAppendix = (values) => {
  const styles = styleReferences(values);
  if (styles.length > 0) {
    const label = pictureList(styles);
    return `LOOK

${label} ${styles.length > 1 ? "decide" : "decides"} how this video looks. In the style statement, name the medium you actually see there — live-action footage, cel animation, an oil painting, claymation, pixel art, a 3D render — and describe its palette, contrast, light, texture and grain as they are in the picture. Every subject is rendered in it, including the ones from the other pictures.

Do not push it toward naturalistic, cinematic or glossy, and do not mix in a second medium. Describe the style, never the picture's content: nothing in it appears in the video. If the user's text names a different style outright, theirs wins.`;
  }
  return (LOOKS[String(values[LOOK_PARAM])] ?? LOOKS[DEFAULT_LOOK]).block;
};

export function lookParam(
  /** The graph's director target, as for `durationParam`. */
  director: ParamTarget,
  /** Whether the graph takes reference pictures, any of which can override it. */
  { references = false }: { references?: boolean } = {},
): ParamDef {
  return {
    id: LOOK_PARAM,
    label: "Look",
    type: "select",
    default: DEFAULT_LOOK,
    options: Object.entries(LOOKS).map(([value, look]) => ({
      value,
      label: look.label,
    })),
    help: `Natural asks the director for real-world light and muted colour, which avoids the over-contrasted AI look. Cinematic leaves the grade to it.${references ? " A picture set to Style only decides the look instead." : ""}`,
    group: "Output",
    targets: [director],
  };
}

export function durationParam(
  ids: Pick<MinimaxNodeIds, "duration">,
  /**
   * The graph's director target, from `directorTarget`. Passed rather than
   * built here because which director a graph runs — and what else contributes
   * to its instructions — is the graph's business, and every control that
   * feeds it has to write the identical target.
   */
  director: ParamTarget,
  /**
   * Per-graph wording. The extend graph times only the segment it adds, not
   * the video that comes out, so the shared label would misstate what the
   * control does there.
   */
  {
    label = "Duration",
    /**
     * Both ends of the trained range, not just the top.
     *
     * The node reports it itself — `length`'s tooltip gives ~124-362 frames at
     * 24fps, which is 5.2s to 15.1s — and only the top of it was ever said here.
     * The bottom matters most on exactly the runs that reach for a short clip: a
     * three-second take with a voice or a track attached is below the range the
     * model was trained on, and the sound is the first thing that goes.
     */
    help = "Snaps to the nearest length the model accepts, so it can land slightly long. The model's trained range is about 5s to 15s, and audio is what suffers first outside it.",
    default: value = 10,
  }: { label?: string; help?: string; default?: number } = {},
): ParamDef {
  return {
    id: "duration",
    label,
    type: "slider",
    default: value,
    min: 1,
    max: 20,
    step: 0.5,
    unit: "sec",
    help,
    group: "Output",
    targets: [
      { node: ids.duration, input: "value" },
      /**
       * The same number, told to the director as well as to the sampler.
       *
       * H3's format wants every shot after the first to open with an absolute
       * cut time inside the video's length, and dialogue has to be speakable
       * in the time available. Neither is decidable without knowing how long
       * the clip is, and until this target existed the director was guessing.
       *
       * It writes the *snapped* length rather than the value on the slider,
       * because that is what will actually come back.
       */
      director,
    ],
  };
}

/**
 * The remix graph's stand-in for a duration control.
 *
 * Its output is exactly as long as the clip that went in — node 163 measures
 * the source's frame count and hands it straight to the sampler — so there is
 * nothing for a user to set, and nothing ComfyUI can tell us in advance. But
 * the director still needs a length for the same two reasons everything else
 * does, so the browser measures the loaded clip and that measurement is written
 * in here.
 *
 * Approximate, and described that way in the prompt: the browser reports
 * wall-clock seconds, while the output is the source's frame count re-encoded
 * at 24fps. For a clip this app generated those are the same number. For an
 * upload at some other frame rate they are not.
 */
export function clipDurationParam(director: ParamTarget): ParamDef {
  return {
    id: "source_seconds",
    label: "Source length",
    type: "measured",
    // Nothing measured yet. clipLengthBlock reads it as "unknown" and tells
    // the director to write no absolute timings at all, which is the safe
    // answer if a generation is submitted before the preview has loaded.
    default: 0,
    group: "Source",
    targets: [director],
  };
}

/**
 * The turbo mode: one LoRA node between the UNET loader and everything that
 * reads it.
 *
 * One spec shared by the graphs that offer it rather than one per workflow,
 * because the distillation is a property of the model rather than of the
 * graph. Only the numbers that genuinely differ are arguments.
 *
 * `requiresModel` names both H3 UNETs in use here, `fl2va` and `ref2va`. The
 * LoRA is distilled against `fl2va` and its author says `ref2va` support is
 * "not yet but planned", with reports underneath of identity reference
 * degrading when it is applied anyway:
 * <https://huggingface.co/larryvrh/MiniMax-H3-Turbo-Lora/discussions/10>
 *
 * Against that: the first turbo mode in this app *was* a `ref2va` graph — a
 * ComfyUI export with this LoRA on Reference to Video, which produced usable
 * takes on this machine. So the pairing is allowed and Reference to Video
 * carries the switch again. The list is still the guard that matters: a graph
 * on some third UNET would splice just as cleanly and fail nothing, which is
 * exactly the case `check:workflows` is here to turn into a failed check
 * rather than a run that finishes looking subtly wrong.
 *
 * **This is the one thing in the app that needs a node pack the base graphs do
 * not.** `MiniMaxH3TurboLoRA` is not a ComfyUI built-in — core ships only
 * EmptyMiniMaxH3LatentAV, MiniMaxH3ImageToVideo, MiniMaxH3ReferenceToVideo and
 * MiniMaxH3SigmaShift. It comes from Larryvrh/ComfyUI-MiniMax-H3-Turbo, with
 * the LoRA file in `models/loras/`. Without both, every workflow still runs
 * with the switch off and every workflow fails with it on. `pnpm check:nodes`
 * checks the turbo graphs too, so it catches this before a render does.
 */
export function h3Turbo(
  /**
   * Scaled from the base graph's estimate rather than measured: the same work
   * at 8 steps instead of 12, with the rewrite, the model load and the decode
   * unchanged. It only paces the progress hint, and the first finished run on
   * a machine replaces it with that machine's own median, so being out by a
   * bit costs nothing.
   */
  estimatedSeconds: number,
  /**
   * Where in the 4–8 range this graph starts.
   *
   * 8 on the `fl2va` graphs, where 4 is a fast setting to iterate at. The two
   * `ref2va` ones start at 4, because there that count is not a cheaper version
   * of the graph — it is the node pack's own complete form, with a sampler built
   * for exactly four steps.
   */
  steps = 8,
): TurboSpec {
  return {
    node: {
      class_type: "MiniMaxH3TurboLoRA",
      // The strength control below overwrites `strength`. `low_vram` is not
      // the export's false, and it is not offered as a switch: off, the pack
      // applies the LoRA at run time ("bypass"), and on a Windows 3090 that
      // crashed the machine more often than merged runs did, even with
      // `--vram-headroom 3`. The restarts were Windows' GPU timeout, fixed on
      // the host with `TdrDelay` (docs/agent-setup.md); bypass has not been
      // retried since. On, it merges the LoRA into the weights once, at an
      // unchanged s/it. The pack says merging is a little softer on a
      // quantized base.
      inputs: {
        lora_name: "minimax_h3_turbo_v4_step600_ema.safetensors",
        strength: 1,
        low_vram: true,
      },
      _meta: { title: "MiniMax-H3 Turbo LoRA" },
    },
    modelInput: "model",
    requiresModel: ["minimax_h3_fl2va", "minimax_h3_ref2va"],
    steps: {
      param: "steps",
      default: steps,
      min: 4,
      max: 8,
      help: "The turbo LoRA converges here. 4 is fastest, 8 is safest.",
    },
    // No `lowVram`: the merge path is not optional here — see `low_vram` on the
    // node above. Leaving the switch out is what keeps a stored "off" from a
    // browser that used it before from reaching the node.
    /**
     * 1 is what the LoRA was trained at. The pack's README gives the two
     * directions: 0.8–0.95 for over-sharp grain, 1.05–1.2 for smear and
     * ghosting on fast motion. Below 1 also tames the punchier contrast and
     * saturation a turbo take has against a standard one at the same seed —
     * the "AI video" look — at the cost of convergence at low step counts.
     */
    strength: {
      input: "strength",
      label: "Turbo strength",
      default: 1,
      min: 0.5,
      max: 1.3,
      step: 0.05,
      help: "1 is as trained. Lower softens the contrast and over-sharpening, and wants 6–8 steps; above 1 fixes smear on fast motion.",
    },
    estimatedSeconds,
    /**
     * On unless someone turns it off. The distilled LoRA is how these graphs
     * are meant to be run here — a standard take costs several times the time
     * for a difference most shots do not show — so the useful default is the
     * fast one, and the switch is there for the take you want to compare.
     *
     * It does mean a fresh install needs the turbo pack before anything
     * generates. That is the trade, and `pnpm check:nodes` names the pack.
     */
    defaultOn: true,
    help: "Applies a distilled LoRA to the diffusion model, so the sampler converges in a handful of steps instead of a dozen or more. Needs the MiniMax-H3 Turbo node pack.",
  };
}

/**
 * The four-step sampler, on every H3 graph here.
 *
 * `MiniMaxH3TurboSampler` comes from the same pack as the turbo LoRA and is
 * built for exactly four steps — it takes no inputs at all, because the
 * schedule is inside it. At four steps it stands in for the graph's
 * `KSamplerSelect`; at any other count nothing changes.
 *
 * Not a switch, and deliberately so. Four steps is not a setting that happens
 * to pair well with this sampler, it is the step count this sampler exists for,
 * so making it a second thing to turn on would only be an opportunity to get
 * the pair wrong. The form says what happened instead of asking.
 *
 * It fires on the value alone rather than on the value *and* turbo, even though
 * four steps is really only useful with the LoRA applied. "Four steps uses the
 * four-step sampler" is a rule a user can hold; "four steps uses it, unless
 * turbo is off, in which case it quietly does not" is not. The cost is that a
 * four-step run in standard mode now wants the turbo pack installed — which is
 * no loss in practice, since a four-step run without the LoRA is not a usable
 * take either way.
 */
export function h3StepSampler({
  suppresses,
  note = "",
}: {
  /**
   * Switches this graph will not take at four steps — see `suppresses`. Only
   * Reference to Video refuses any; the rule is about that graph's four-step
   * form rather than about four steps in general, so it is not shared here.
   */
  suppresses?: SpliceId[];
  /** Appended to the shared note, for a graph that swaps more than the sampler. */
  note?: string;
} = {}): StepSampler {
  return {
    param: "steps",
    atValue: 4,
    replaces: "KSamplerSelect",
    node: {
      class_type: "MiniMaxH3TurboSampler",
      // Empty, as exported. The schedule is the node.
      inputs: {},
      _meta: { title: "MiniMax-H3 Turbo Sampler (4-step)" },
    },
    suppresses,
    note:
      "At 4, the pack's dedicated 4-step sampler replaces the default one." +
      (note ? ` ${note}` : ""),
    /**
     * Shared by all five graphs, because all five start their steps slider at
     * four and the distilled sampler assumes the LoRA under it on every one of
     * them. It used to be carried by Reference to Video's pin, which meant the
     * other four could be run at four steps with the switch off.
     */
    requiresTurbo:
      "Four steps needs the distilled LoRA under it — the sampler at that count is the turbo pack's own and has nothing to converge on without it. Turn Turbo back on, or move the step count up.",
  };
}

/**
 * The patches every H3 graph here offers, in the order they stack.
 *
 * A shared builder because nothing about either is per graph — unlike turbo,
 * they attach to the sampling model rather than to a particular checkpoint, so
 * there is no `requiresModel` equivalent to check and no step range to retune.
 * The same two nodes, with the same settings, on all five.
 *
 * **Both need something the base graphs do not**, and SageAttention starts on —
 * so on an install missing its pack, every workflow dies several minutes in on a
 * class or a kernel nobody recognises, and turning the switch off is the way back
 * to a graph that runs. Spectrum starts off: see h3Spectrum. `pnpm check:nodes` checks the patched form of each graph too,
 * and reports the owning package off the install itself, so it names what is
 * missing rather than leaving you to guess.
 */
export function h3Patches(): PatchDef[] {
  return [h3Sage(), h3Spectrum()];
}

/**
 * The bases a MiniMax-H3 LoRA may be applied to, as filename prefixes.
 *
 * The distinction is not quantisation but *basis*. `bf16` and the scaled fp8
 * checkpoints hold their weights the way the LoRA was trained against them;
 * `_int8_convrot`, `_nvfp4` and `_w4a8` hold a rotated or otherwise transformed
 * version of the same weights. A LoRA loads into a rotated base without any
 * error and then produces warped faces, melting limbs and objects that vanish
 * mid-shot — which is worse than a failure, because the run finishes.
 *
 * This is about MiniMax-H3 LoRAs in general rather than about any one of them.
 * The stored graphs all load `_pruned_int8_convrot`, which is what the official
 * ComfyUI H3 tutorial defaults to, so every LoRA offered here has to bring its
 * own base with it — see `PatchBase`.
 */
const H3_FL2VA_LORA_BASES = [
  "minimax_h3_fl2va_bf16",
  "minimax_h3_fl2va_pruned_fp8_scaled",
];

/**
 * And the same for the reference backbone. Only the bf16 one: the quantised
 * `ref2va` checkpoints are `_int8_convrot`, which is the rotated basis.
 * Comfy-Org has since published `minimax_h3_ref2va_pruned_fp8_scaled`, the
 * same kind of base as the fl2va Lighter base; untested with the LoRA here.
 */
const H3_REF2VA_LORA_BASES = ["minimax_h3_ref2va_bf16"];

/**
 * The LoRAs the content switch offers, in the order they are shown. The first
 * is what a fresh install selects.
 *
 * Curated by hand rather than read off the ComfyUI install. A `models/loras/`
 * listing is mostly LoRAs for other model families — SDXL, Flux, Wan — every one
 * of which would splice into an H3 graph without an error and produce nothing
 * but noise. What earns an entry here is that someone has run it on these graphs
 * and knows which base it needs and where its strength lands.
 *
 * Adding one is an entry in this array and nothing else: no new switch, no new
 * storage key, no new checks. `check:workflows` validates each entry's base
 * against `H3_LORA_BASES`, and `check:nodes` asks the install about each one's
 * file and checkpoint.
 */
const H3_CONTENT_LORAS: PatchChoice[] = [
  {
    id: "vhs-tape",
    label: "VHS tape",
    file: "vh5tape-comfyui.safetensors",
    /**
     * One checkpoint per model family. The same LoRA file runs on both H3
     * backbones, and each has its own non-rotated checkpoint — so this is a
     * list rather than a single base, and which one applies is decided by what
     * the graph already loads. See `PatchBase.forModel`.
     */
    bases: [
      {
        forModel: ["minimax_h3_fl2va"],
        value: "minimax_h3_fl2va_bf16.safetensors",
        /**
         * The other base on the model card's ✅ list, offered as a switch
         * because which of the two to run is a question about the machine
         * rather than about the shot: bf16 is the better one and the one to use
         * if it fits, and the scaled fp8 checkpoint is much smaller and much
         * easier on VRAM. On a card that cannot hold bf16 — or that simply has
         * not downloaded it, which is a large file — the choice is this or
         * nothing.
         *
         * Both are non-rotated, which is the only property that actually
         * decides whether the LoRA may be applied at all. That is what makes
         * this a switch rather than a trap: neither side can produce the
         * melting-limbs failure, so it is a straight quality-for-memory trade.
         */
        alternate: {
          value: "minimax_h3_fl2va_pruned_fp8_scaled.safetensors",
          label: "Lighter base",
          help: "Runs the LoRA on the scaled fp8 checkpoint instead of bf16. Smaller and much easier on VRAM, at some quality cost — the one to use if bf16 will not fit or is not downloaded.",
        },
        allowed: H3_FL2VA_LORA_BASES,
      },
      {
        /**
         * The reference backbone, which Reference to Video and Remix run.
         *
         * **Not on the model card.** It lists `fl2va` bases only and says the
         * LoRA is designed for text-to-video and image-to-video, so this pairing
         * is ours rather than the author's. What is checked is that it applies
         * at all: on `minimax_h3_ref2va_bf16` all 104 of the LoRA's modules
         * attach with no unmatched keys — the same number the card reports for
         * `fl2va` — and a same-seed pair with and without it differs. So the
         * mechanism is sound; whether the *look* is worth having on a graph
         * whose job is holding a likeness is a judgement to make from takes.
         *
         * No alternate yet: see H3_REF2VA_LORA_BASES. That makes this switch
         * the one thing left on the reference graphs that loads the 66 GB bf16
         * checkpoint — opt-in, because on a 24 GB card it streams from system
         * RAM every step, which is fine with RAM to spare and very slow
         * without. Everything else on those
         * graphs runs on the quantised pair; see minimax-h3-ref.ts.
         */
        forModel: ["minimax_h3_ref2va"],
        value: "minimax_h3_ref2va_bf16.safetensors",
        allowed: H3_REF2VA_LORA_BASES,
      },
    ],
    strength: {
      input: "strength_model",
      label: "Strength",
      // The stacked number, because Turbo is on by default. The author's scale:
      // 1.0 is full effect, 0.7–0.9 softens a heavy prompt, 0.4–0.6 is what to
      // use stacked on a distilled LoRA, and ~1.5 is "barely-watchable tape".
      default: 0.5,
      min: 0,
      max: 1.5,
      step: 0.05,
      help: "0.4–0.6 stacked on Turbo, where the two LoRAs' perturbations add. 1 is full effect with Turbo off; past that it heads for barely-watchable tape.",
    },
    /**
     * The trigger, and the graded phrases that follow it. Both verbatim from
     * the LoRA's model card, which specifies the order as trigger first, damage
     * tier second, scene third — which is what the join node produces.
     *
     * <https://huggingface.co/KennethFal/vh5tape-vhs-lora-minimax-h3>
     */
    prompt: {
      trigger: "vh5tape",
      label: "Tape damage",
      help: "How worn the tape reads. Written into the prompt in front of what you typed, which is what the LoRA was trained to answer to.",
      /**
       * Medium rather than the first offered. Turbo's four-step sampler already
       * softens the grain and the stacked strength is half, so starting at
       * Light would stack three things that all pull the same way and show
       * almost nothing — which reads as "the LoRA does not work" rather than as
       * a setting.
       */
      defaultTier: "medium",
      tiers: [
        {
          id: "light",
          label: "Light",
          phrase: "lightly worn VHS tape with slight analog noise",
        },
        {
          id: "medium",
          label: "Medium",
          phrase: "worn VHS tape recording with visible tape damage",
        },
        {
          id: "heavy",
          label: "Heavy",
          phrase:
            "badly damaged VHS tape with heavy tracking errors and distortion",
        },
      ],
    },
    help: "The look of tape — soft grain, bloomed highlights, colour bleeding at the edges. Best at 4:3 and near 1 megapixel, at 20–25 steps with Turbo off; Turbo's 4-step sampler softens the grain, and very low resolutions are unstable.",
  },
];

/**
 * The content-LoRA switch: one `LoraLoaderModelOnly` stacked behind the turbo
 * LoRA, holding whichever LoRA is picked from the list above.
 *
 * A patch rather than a mode of its own, because it is one node on a switch and
 * nothing else about the run changes shape — the step range is turbo's business,
 * not this LoRA's.
 *
 * What the switch owns is only what is true of every LoRA in the list: the
 * loader class, which input the file goes in, and where in the model chain it
 * sits. Everything that varies — the file, the checkpoint it needs, the strength
 * it converges at — belongs to the entry. Hanging those off the switch would
 * make the first LoRA's answers silently apply to every one added later.
 *
 * `LoraLoaderModelOnly` is ComfyUI core, unlike the turbo LoRA's own loader, so
 * this switch needs no node pack — only the files in `models/loras/`.
 *
 * Off by default. These are looks rather than ways of running the model: the
 * other two patches ship on because a run is better with them whatever the shot
 * is, and one of these is only right when the shot wants it. Each also moves the
 * graph onto a heavier checkpoint, which is not a cost to hand someone who never
 * asked for the look.
 */
export function h3ContentLora(): PatchDef {
  return {
    id: "style",
    label: "Use additional content LoRA",
    node: {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        // Both are placeholders, overwritten by the chosen entry and its own
        // strength control. Named here so the node is a complete one on its
        // own, the way every other spliced node is.
        lora_name: "",
        strength_model: 1,
      },
      _meta: { title: "Content LoRA" },
    },
    modelInput: "model",
    choices: {
      fileInput: "lora_name",
      label: "LoRA",
      options: H3_CONTENT_LORAS,
    },
    help: "Applies one more LoRA on top of the diffusion model, and moves the graph onto a checkpoint that LoRA can actually run on.",
  };
}

/**
 * The SageAttention patch: KJNodes' `PathchSageAttentionKJ`, swapping the
 * attention implementation the model runs on.
 *
 * The class name's misspelling is the pack's, not a typo here — correcting it
 * would name a node ComfyUI does not have.
 *
 * KJNodes is already required by Remix and Extend, so this switch usually adds
 * no new pack. It does add a requirement the packs table cannot express: the
 * `sageattention` Python package has to be installed in ComfyUI's own
 * environment, because the node patches in a kernel rather than shipping one.
 * A ComfyUI with the node but not the package fails at generation time.
 *
 * `sage_attention: "auto"` lets the node pick the best kernel the host actually
 * has, which is the only value that is right on more than one machine.
 * `allow_compile` is the export's, and is what makes the first run of a session
 * slower than the ones after it.
 */
function h3Sage(): PatchDef {
  return {
    id: "sage",
    label: "SageAttention",
    node: {
      class_type: "PathchSageAttentionKJ",
      inputs: {
        sage_attention: "auto",
        allow_compile: true,
      },
      _meta: { title: "Patch Sage Attention KJ" },
    },
    modelInput: "model",
    defaultOn: true,
    help: "Runs attention through SageAttention's quantised kernels instead of the default. Needs KJNodes and the sageattention package installed on the ComfyUI host.",
  };
}

/**
 * The Spectrum forecaster: one `SpectrumApplyMiniMaxH3` node wrapping whatever
 * model is about to be sampled.
 *
 * The inputs below are the ComfyUI export verbatim. They are the node pack's
 * own tuning of its method — what each one trades is its business, not this
 * app's — so none of them is exposed and none should be edited here without a
 * fresh export to copy from.
 */
function h3Spectrum(): PatchDef {
  return {
    id: "spectrum",
    label: "Spectrum",
    node: {
      class_type: "SpectrumApplyMiniMaxH3",
      inputs: {
        enabled: true,
        blend_weight: 0.5,
        degree: 1,
        ridge_lambda: 0.1,
        window_size: 2,
        flex_window: 0.75,
        warmup_steps: 1,
        tail_actual_steps: 1,
        max_history: 8,
        debug: false,
        history_storage: "system_ram",
        bootstrap_first_forecast: true,
        anchor_residual_feedback: false,
        selective_rollback_correction: false,
        offline_smoothing_replay: true,
        audio_blend_weight: 0,
        offline_archive_storage: "system_ram",
        model_aware_mode: "off",
        model_aware_risk_threshold: 0.65,
        model_aware_trust_shrinkage: false,
        model_aware_replay_generic_correction: false,
      },
      _meta: { title: "Spectrum Apply MiniMax H3" },
    },
    modelInput: "model",
    // Neither patch declares an estimate. Both plainly change how long a run
    // takes, but by how much is a fact about this machine and this graph, and
    // the history learns that from the first finished run in the combination.
    // A number invented here would only be wrong until then.
    //
    // Off unless someone turns it on. Its forecast steps leave visible faults in
    // enough takes that the time it saves is not worth being the default; the
    // switch is there for a draft where speed matters more than the take.
    defaultOn: false,
    help: "Forecasts sampler steps from the ones already taken instead of computing every one in full. Needs the Spectrum node pack.",
  };
}

/**
 * What a reference is there to pin, as a choice the user makes per image.
 *
 * These four are not an arbitrary menu — they are the four relationship markers
 * in H3's retention_analysis, in the terms someone uploading a photograph would
 * think in. Keeping everything is fully_preserved; releasing some facets to the
 * scene is partially_preserved; moving facets onto whoever the scene casts is
 * attribute_transfer; keeping only the rendering is weak_reference. The director
 * used to infer that marker from prose, which is the one thing in the format it
 * had no evidence for.
 *
 * `facets` is written into the director's instructions verbatim, so its wording
 * has to stay inside the vocabulary PRESERVATION_FACETS defines.
 */
const KEEP_MODES = {
  everything: {
    label: "Everything — identity, build, costume, gear",
    facets:
      "identity, proportions, costume, accessories, markings and subject style",
    marker: "fully_preserved",
    note: "Only the performance and the setting are the scene's to choose.",
    restyled: {
      facets: "identity, proportions, costume, accessories and markings",
      marker: "partially_preserved",
      note: "Only the performance and the setting are the scene's to choose; how this subject is rendered is the style picture's.",
    },
  },
  identity: {
    label: "Identity only — the scene dresses them",
    facets: "identity, proportions and subject style",
    marker: "partially_preserved",
    note: "Costume, accessories and markings are released: whatever the user's prompt calls for is what this subject wears, and the reference's own clothing carries no weight. Their face, build and rendering are unchanged.",
    restyled: {
      facets: "identity and proportions",
      marker: "partially_preserved",
      note: "Costume, accessories and markings are released: whatever the user's prompt calls for is what this subject wears, and the reference's own clothing carries no weight. Their face and build are unchanged.",
    },
  },
  costume: {
    label: "Costume and gear only — a different wearer",
    facets: "costume, accessories and markings",
    marker: "attribute_transfer",
    note: "The outfit and what is worn or carried with it move onto whoever the scene casts. Do not preserve the face, the build or the identity of the person in this image — they are a coat hanger, not a character.",
  },
  style: {
    label: "Style only — a look, not a subject",
    facets: "subject style, palette and rendering",
    marker: "weak_reference",
    note: "This image contributes a manner of rendering and nothing else. Do not put its subject in the video, and do not treat anything in it as a character, an object or a location the scene contains. Its medium, palette and rendering are the whole video's, every other subject's included.",
  },
} as const satisfies Record<
  string,
  {
    label: string;
    facets: string;
    marker: string;
    note: string;
    /**
     * The facets and marker when another picture is set to Style only. A
     * subject held at its own subject style would be drawn in two manners at
     * once — a photograph of someone beside a cel-shaded style picture is a
     * request for them cel-shaded — so the style picture takes that facet.
     *
     * With its own note, because the plain one can say the subject's rendering
     * is kept — the opposite of the "released" line that follows it.
     */
    restyled?: { facets: string; marker: string; note: string };
  }
>;

/**
 * What a reference *clip* can be asked to carry, which is not what a picture
 * carries.
 *
 * MiniMax's own guidance is blunt about it: a reference video pins motion,
 * camera, grade and grain — **not identity**. Identity comes from a still, and
 * a clip attached in the hope of holding a face will not hold one. So these are
 * a different set of axes from KEEP_MODES rather than a reuse of them, and the
 * first version of this control was wrong for reusing them: it offered
 * "identity, proportions, costume, accessories, markings", none of which is
 * something a clip decides, and defaulted to the one the model cannot do.
 *
 * `marker` still has to come out of the four the format defines.
 * `attribute_transfer` is the honest one for motion — the facets move onto
 * whoever the scene casts, which is exactly what transferring a walk is.
 */
type KeepMode = keyof typeof KEEP_MODES;

const VIDEO_KEEP_MODES = {
  motion_camera: {
    label: "Motion and camera — how it moves and how it is shot",
    facets: "movement, pacing, timing and camera behaviour",
    marker: "attribute_transfer",
    note: "The way things move and the way the camera moves carry over onto whatever the scene casts. Do not copy the person, the clothing or the place from the clip.",
    example:
      "<Video 1> provides the measured walking pace and the slow half-orbit camera move.",
  },
  motion: {
    label: "Motion only — how it moves",
    facets: "movement, pacing and timing",
    marker: "attribute_transfer",
    note: "Only the manner and rhythm of the movement carries over. The camera is the scene's to choose, and so is everything about who or what is moving — do not copy the person, the clothing or the place from the clip.",
    example:
      "<Video 1> provides the measured walking pace and the two-step turn.",
  },
  look: {
    label: "Look only — grade, grain and palette",
    facets: "grade, grain, palette and rendering",
    marker: "weak_reference",
    note: "The clip contributes a treatment and nothing else. Nothing in it is a character, an object or a location the scene contains, and none of its movement carries over.",
    example:
      "<Video 1> provides the cool blue grade and the heavy 16mm grain.",
  },
  everything: {
    label: "Motion, camera and look",
    facets: "movement, pacing, timing, camera behaviour, grade, grain and palette",
    marker: "partially_preserved",
    note: "How it moves, how it is shot and how it is graded all carry over. Who and what is on screen does not — do not copy the person, the clothing or the place from the clip.",
    example:
      "<Video 1> provides the measured walking pace, the slow half-orbit camera move and the cool blue grade.",
  },
} as const;

type VideoKeepMode = keyof typeof VIDEO_KEEP_MODES;

/**
 * What a reference clip pins by default.
 *
 * Motion and camera, because that is what MiniMax says a reference video is
 * for, and because the alternative failure is the expensive one: a clip left to
 * pin everything makes the model reproduce it, which `ref_videos` conditioning
 * already leans towards without help from the instructions.
 */
const DEFAULT_VIDEO_KEEP: VideoKeepMode = "motion_camera";

function videoKeepMode(
  value: ParamValue | undefined,
): (typeof VIDEO_KEEP_MODES)[VideoKeepMode] {
  const key = String(value ?? DEFAULT_VIDEO_KEEP);
  return (
    VIDEO_KEEP_MODES[key as VideoKeepMode] ??
    VIDEO_KEEP_MODES[DEFAULT_VIDEO_KEEP]
  );
}

/** The "what to keep" control for a reference clip. See referenceKeepParam. */
export function referenceVideoKeepParam(
  director: ParamTarget,
  { id, revealedBy }: { id: string; revealedBy?: string },
): SelectParam {
  return {
    id,
    label: "What to keep from the clip",
    type: "select",
    default: DEFAULT_VIDEO_KEEP,
    options: Object.entries(VIDEO_KEEP_MODES).map(([value, mode]) => ({
      value,
      label: mode.label,
    })),
    help: "What the clip pins. A clip cannot hold a face — attach a reference image for that, and the clip moves it.",
    group: "References",
    revealedBy,
    targets: [director],
  };
}

const DEFAULT_KEEP: KeepMode = "everything";

function keepMode(value: ParamValue | undefined): (typeof KEEP_MODES)[KeepMode] {
  const key = String(value ?? DEFAULT_KEEP);
  return KEEP_MODES[key as KeepMode] ?? KEEP_MODES[DEFAULT_KEEP];
}

/**
 * The pictures set to Style only, by slot number, among those actually wired.
 *
 * Read off the submission alone, so the look block can ask it on any graph:
 * one with no reference slots has none.
 */
export function styleReferences(values: Record<string, ParamValue>): number[] {
  const styles: number[] = [];
  const filled = leadingReferences(values, ORDINALS.length);
  for (let index = 1; index <= filled; index += 1) {
    if (referenceKeep(values, index) === "style") styles.push(index);
  }
  return styles;
}

/** "<Picture 2>", "<Picture 2> and <Picture 3>". */
const pictureList = (indexes: number[]) =>
  indexes
    .map((index) => `<Picture ${index}>`)
    .join(", ")
    .replace(/, ([^,]*)$/, " and $1");

/** What a reference slot is set to keep, by key. See KEEP_MODES. */
export function referenceKeep(
  values: Record<string, ParamValue>,
  index: number,
): KeepMode {
  const key = String(values[keepParamId(index)] ?? DEFAULT_KEEP);
  return key in KEEP_MODES ? (key as KeepMode) : DEFAULT_KEEP;
}

/**
 * The "what to keep" control for one reference slot.
 *
 * It writes only the director target: there is no node input for this, because
 * it is not something H3 takes as a parameter — it is a statement about a
 * picture that has to reach the model as part of the written prompt. The
 * director target is what carries it there.
 */
export function referenceKeepParam(
  director: ParamTarget,
  index: number,
  { advanced = false, revealedBy }: { advanced?: boolean; revealedBy?: string } = {},
): SelectParam {
  return {
    id: keepParamId(index),
    label:
      index === 1 ? "What to keep" : `What to keep from the ${ordinal(index)}`,
    type: "select",
    default: DEFAULT_KEEP,
    options: REFERENCE_KEEP_OPTIONS,
    help: "What this image pins. Everything else is the scene's to decide.",
    group: "References",
    advanced,
    revealedBy,
    targets: [director],
  };
}

/** The choices a picture's "what to keep" offers, for a control outside the form. */
export const REFERENCE_KEEP_OPTIONS = Object.entries(KEEP_MODES).map(([value, mode]) => ({
  value,
  label: mode.label,
}));

/** The filled reference slots, in order, as picture and what it keeps. */
export function referencesIn(
  values: Record<string, ParamValue>,
  count: number,
): Array<{ image: string; keep: KeepMode }> {
  return Array.from({ length: leadingReferences(values, count) }, (_, index) => ({
    image: String(values[imageParamId(index + 1)]),
    keep: referenceKeep(values, index + 1),
  }));
}

/** The same slots written back, emptying those past the end of the list. */
export function referenceValues(
  references: Array<{ image: string; keep: string }>,
  count: number,
): Record<string, ParamValue> {
  const values: Record<string, ParamValue> = {};
  for (let index = 1; index <= count; index += 1) {
    const reference = references[index - 1];
    values[imageParamId(index)] = reference?.image ?? "";
    values[keepParamId(index)] = reference?.keep ?? DEFAULT_KEEP;
  }
  return values;
}

/** Both halves of a reference slot, named by the convention below. */
const keepParamId = (index: number) => `reference_${index}_keep`;
const imageParamId = (index: number) => `reference_image_${index}`;

/**
 * How a slot is named in prose. Only ever indexes slots the graph actually
 * wires, so it runs out where the graphs do rather than at some general limit.
 */
const ORDINALS = ["first", "second", "third", "fourth", "fifth"] as const;
const ordinal = (index: number) => ORDINALS[index - 1] ?? `${index}th`;

/**
 * One reference slot: the upload and the facet select that describes it.
 *
 * Both halves are built here so a graph adding a slot cannot end up with an
 * image control and no matching instruction to the director — which would show
 * the picture to the model with nothing said about what to do with it.
 *
 * Every slot past the first is optional and reveals the next one: `revealedBy`
 * keeps an empty slot's controls out of the form entirely until the slot before
 * it has an image, so the panel grows with what has actually been uploaded.
 * That, and `leadingReferences` below, are the same rule seen from the two
 * ends — the form only offers contiguous slots, and the server only honours
 * them.
 */
export function referenceSlot({
  index,
  node,
  director,
  firstRequired = true,
}: {
  index: number;
  /** The LoadImage this slot's upload fills. */
  node: string;
  director: ParamTarget;
  /**
   * Whether a run has to have a picture in the first slot.
   *
   * True wherever a picture is the only reference the graph can take. A graph
   * that also accepts a reference track passes false and does its own checking,
   * because "at least one of two different controls" is a rule about the pair
   * and this flag can only speak for one of them.
   */
  firstRequired?: boolean;
}): ParamDef[] {
  const image: ImageParam = {
    id: imageParamId(index),
    label: index === 1 ? "Reference image" : `${titleOrdinal(index)} reference`,
    type: "image",
    default: "",
    required: index === 1 && firstRequired,
    help:
      index === 1
        ? firstRequired
          ? "The subject the video is built around."
          : "The subject the video is built around. Optional if a track is attached."
        : `Optional. Refer to it as <Picture ${index}>.`,
    group: "References",
    revealedBy: index === 1 ? undefined : imageParamId(index - 1),
    // The first stays a full drop target: it is what the workflow is built
    // around. The rest are a row until used.
    compact: index > 1,
    targets: [{ node, input: "image" }],
  };

  return [
    image,
    // Hidden until its own image is there: a facet dropdown for a picture
    // nobody has uploaded describes nothing.
    referenceKeepParam(director, index, {
      revealedBy: index === 1 ? undefined : imageParamId(index),
    }),
  ];
}

/**
 * Close a gap in the reference slots, promoting later pictures into it.
 *
 * The slots are a chain: each is revealed by the one before it having a
 * picture, and `leadingReferences` counts from the first and stops at the first
 * empty. Both assume the filled slots are contiguous, and clearing one in the
 * middle breaks that assumption in the worst way — with pictures in slots 1 and
 * 2, clearing the first leaves the second holding a picture and hidden (its
 * opener is empty) while the third shows (its opener is not). The form then
 * reads as one empty slot and a third, and at submit the surviving picture is
 * counted as absent and dropped.
 *
 * So a cleared slot is closed rather than left open: whatever was below moves
 * up, with the facet setting that describes it, and the slot that falls off the
 * end resets. That is what "delete the first of two" means to anyone doing it.
 *
 * Values for a graph with no such slots come back untouched.
 */
export function compactReferenceSlots(
  values: Record<string, ParamValue>,
): Record<string, ParamValue> {
  // How many the graph declares, read off the submission rather than passed in:
  // the count lives in the workflow file as a list of loader nodes, and a second
  // copy of it here would be one to keep in step.
  let count = 0;
  while (values[imageParamId(count + 1)] !== undefined) count += 1;
  if (count === 0) return values;

  const filled: Array<{ image: ParamValue; keep: ParamValue }> = [];
  for (let index = 1; index <= count; index += 1) {
    const image = values[imageParamId(index)];
    if (typeof image !== "string" || image.trim() === "") continue;
    filled.push({ image, keep: values[keepParamId(index)] ?? DEFAULT_KEEP });
  }

  const next = { ...values };
  for (let index = 1; index <= count; index += 1) {
    const slot = filled[index - 1];
    next[imageParamId(index)] = slot?.image ?? "";
    // An emptied slot forgets what it was for as well. A facet left behind
    // would silently describe the next picture uploaded into that slot.
    next[keepParamId(index)] = slot?.keep ?? DEFAULT_KEEP;
  }
  return next;
}

/** Whether a param id is one of those slots, for deciding when to compact. */
export function isReferenceImage(id: string): boolean {
  return /^reference_image_\d+$/.test(id);
}

const titleOrdinal = (index: number) => {
  const word = ordinal(index);
  return `${word[0].toUpperCase()}${word.slice(1)}`;
};

/**
 * How many reference slots are filled, counting from the first and stopping at
 * the first empty one.
 *
 * "Counting from the first" is the whole point. The form only reveals a slot
 * once the one before it has an image, so filled slots are contiguous — but a
 * value cleared afterwards, or a stale submission, could leave a gap. Anything
 * past a gap is treated as absent by both the director instructions and the
 * graph, so the two cannot disagree about which pictures the model is getting.
 */
export function leadingReferences(
  values: Record<string, ParamValue>,
  count: number,
): number {
  let filled = 0;
  while (filled < count && values[imageParamId(filled + 1)]) filled += 1;
  return filled;
}

/**
 * What to say when a track has been attached as a reference.
 *
 * The director cannot hear it — the rewrite stage is shown images and nothing
 * else — so this block is not a description of the music, and must not pretend
 * to be one. What it does is stop the two halves of the output contradicting
 * each other: the director writes `non_diegetic_music` and `overall_soundscape`
 * on every run, and left to itself it invents a score, which is then the score
 * the model is asked for on top of the one it was handed.
 *
 * It says nothing about what is on screen. A track sits alongside whatever
 * pictures are attached rather than in place of them, and a run with a track
 * and no picture is told so by `referenceFacets` instead — that appendix speaks
 * for the pictures, so it is the one that has to say when there are none.
 *
 * Keyed off the param id rather than passed a boolean, on the same terms as
 * every other appendix here: it reads the submission, so a graph adding the
 * control gets the instruction with it.
 */
/**
 * What each piece of attached audio is called in H3's format, for a run that
 * may carry three of them.
 *
 * The node presents references as images, then each video preceded by its own
 * soundtrack, then the standalone audios in wiring order, numbering 1-based per
 * type. So a clip's soundtrack takes <Audio 1> and pushes the standalone ones
 * down, and between the standalone ones the order is the order `finalize`
 * leaves them in — which is the order of the slots, compacted so there is no
 * hole.
 *
 * One function because three appendices have to agree about it and there is no
 * way to check that they do: a director told the voice is <Audio 2> while the
 * model was handed it as <Audio 1> writes a prompt about a reference that is
 * not there, and nothing downstream can see the disagreement. Adding a fourth
 * kind of audio is an argument here and a line in the returned object rather
 * than three edits that have to match.
 */
export interface AudioLabels {
  /** The clip's own soundtrack, when it was attached along with the clip. */
  soundtrack?: string;
  /** The standalone music track. */
  track?: string;
  /** The standalone voice reference. */
  voice?: string;
  /**
   * A second voice reference, for a second speaker. Wired after the first
   * unless `secondVoiceFirst` — see `referenceVoice` for why the order is a
   * choice.
   */
  secondVoice?: string;
}

export function audioLabels({
  soundtrack = false,
  track = false,
  voice = false,
  secondVoice = false,
  secondVoiceFirst = false,
}: {
  soundtrack?: boolean;
  track?: boolean;
  voice?: boolean;
  secondVoice?: boolean;
  /** The two voices wired the other way round. Only means anything beside both. */
  secondVoiceFirst?: boolean;
}): AudioLabels {
  const labels: AudioLabels = {};
  let next = 1;
  // In wiring order, which is what decides the numbers. A slot that is not
  // attached takes no number and leaves none behind — `finalize` compacts the
  // variadic inputs for exactly this reason.
  if (soundtrack) labels.soundtrack = `<Audio ${next++}>`;
  if (track) labels.track = `<Audio ${next++}>`;
  if (secondVoice && secondVoiceFirst) labels.secondVoice = `<Audio ${next++}>`;
  if (voice) labels.voice = `<Audio ${next++}>`;
  if (secondVoice && !secondVoiceFirst) labels.secondVoice = `<Audio ${next++}>`;
  return labels;
}

/** How an appendix is told what this run's audio is called. See `audioLabels`. */
export type AudioLabelsFor = (values: Record<string, ParamValue>) => AudioLabels;

export function referenceTrack(
  paramId: string,
  /**
   * What this track is called this run. Passed rather than assumed to be
   * <Audio 1>, because a clip's soundtrack and a voice reference both change
   * the number — see `audioLabels`.
   */
  labelsFor: AudioLabelsFor,
  /**
   * Whether the track is locked in as the soundtrack this run, on a graph that
   * offers that. A locked track is a different brief rather than an addendum to
   * this one: nothing about the sound is the model's to write. See
   * `lockedTrackBlock`.
   */
  locked?: (values: Record<string, ParamValue>) => boolean,
): DirectorAppendix {
  return (values) => {
    if (!String(values[paramId] ?? "").trim()) return "";
    const label = labelsFor(values).track ?? "<Audio 1>";
    if (locked?.(values)) return lockedTrackBlock(label);

    return `A MUSIC TRACK HAS BEEN ATTACHED

The user has supplied a piece of music as a reference, and the model is given it directly, as ${label}. You have not heard it and you are not being asked to describe it.

So write non_diegetic_music as deference rather than as a specification: say that the score is ${label} and that it plays throughout, and name no genre, tempo, key or instrument you have not been told. Inventing one asks the model for a second piece of music over the one it already has.

Give ${label} its own line in subject_definitions saying that it supplies the score, and its own line in retention_analysis with an audio marker. It is a reference the model was handed, and a reference the prompt never names is one it has to guess the purpose of.

overall_soundscape is still yours to write, and it is the diegetic sound — what is audible in the scene itself. Keep it to that, and keep it sparse enough to sit under a track rather than compete with one.

This track is music. It is not a voice reference, and it says nothing about how anyone in this video sounds — so do not cite it as the source of anyone's speech, and do not give it a speaker ID.

What is on screen is where your attention belongs. Nothing about the attached track changes it unless the user's own text says it does — but if they have asked for movement on the beat, a performance, or anything else timed to the music, write that into the action.`;
  };
}

/**
 * What to say when recordings have been attached to supply *voices*.
 *
 * The other half of the pair with `referenceTrack`, and the reason there are
 * separate slots rather than one control with a purpose select. The node takes
 * up to three standalone audios and numbers them in wiring order, so music and
 * a voice — or music and two voices — can be attached to the same run, and
 * they are not settings of one thing. A score is deferred to and written into
 * `non_diegetic_music`; a voice belongs to one speaker, takes that speaker's ID,
 * and never goes near the score at all.
 *
 * **One voice, one speaker, and everyone else voiced from text.** H3 does not
 * keep a voice reference local to its speaker on its own — a scene with the
 * referenced man and a second character came back with both speaking in the
 * recording, prompt instructions against it notwithstanding, and the same leak
 * is reported upstream for plain text voice descriptions
 * (Comfy-Org/ComfyUI#15454). What this block can do is leave the model as
 * little room as possible: MiniMax's own format binds a voice with the
 * speaker's global ID (`<Audio 1> is the voice-timbre reference for <Subject 3>
 * (S1)`), gives a speaker who is not referenced a concrete voice of their own,
 * and never mentions the recording anywhere else. A negation — "not <Audio 1>"
 * beside the other character — is still the label beside that character.
 *
 * The ordering rule is a hypothesis rather than a documented behaviour. A
 * standalone `ref_audio` is laid on the same positional coordinates as the
 * audio being generated, immediately before it (see `VOICE_TRIM_DEFAULT` in
 * minimax-h3-ref.ts), so the first voice after it is the one reading as a
 * continuation of the recording. Letting the referenced speaker have that
 * position is cheap if it is wrong.
 *
 * With two voices it has to be the *second* one's speaker. The recordings
 * stack in wiring order and the generated audio starts where the last of them
 * ends, so whoever speaks first inherits that recording. A scene opening on the
 * first voice's speaker came back with the two voices swapped (2026-09-30),
 * binding lines and all — so the rule names which referenced speaker opens,
 * not just that one does.
 *
 * Telling the director that was not enough on its own. A script that opens on
 * the other speaker can only be fixed by giving the opener a line the user
 * never wrote, and the user's "Patrick speaks first" argues against it
 * (2026-10-01). So the graph asks who opens and wires that voice last — see
 * `secondVoiceFirst` in `audioLabels` — and the voices are read here in label
 * order, so the opener is always the recording that was wired last.
 *
 * What it does *not* do is decide what is carried over from the first voice.
 * That is `audioKeep`, which writes the marker and the rule underneath it, and
 * which sits after this in the appendix list so it lands last. A second voice
 * has no such control — it is only ever voice referencing — so its marker is
 * stated here.
 *
 * Reads the submission rather than taking booleans, on the same terms as every
 * other appendix here.
 */
export interface VoiceSlot {
  /** The control holding the recording. Nothing to say without one. */
  param: string;
  /**
   * Whether this slot counts this run. Defaults to "the control has a file";
   * a second voice passes its own, because it only counts beside a first.
   */
  attached?: (values: Record<string, ParamValue>) => boolean;
  /** What it is called this run, out of `audioLabels`. */
  label: (labels: AudioLabels) => string | undefined;
  /** The control saying whose voice it is, in the user's own words. Optional. */
  ownerParam?: string;
  /**
   * The marker, when no "what to keep" control decides it. Left out for the
   * slot `audioKeep` speaks for.
   */
  marker?: string;
}

/** The N in `<Audio N>`. */
const audioNumber = (label: string): number =>
  Number(/\d+/.exec(label)?.[0] ?? 0);

export function referenceVoice({
  voices,
  labelsFor,
}: {
  /** Either order — they are read back in label order, which is wiring order. */
  voices: VoiceSlot[];
  /** What each is called this run — see `audioLabels`. */
  labelsFor: AudioLabelsFor;
}): DirectorAppendix {
  return (values) => {
    const labels = labelsFor(values);
    const present = voices
      .filter((voice) =>
        voice.attached
          ? voice.attached(values)
          : String(values[voice.param] ?? "").trim() !== "",
      )
      .map((voice) => ({
        label: voice.label(labels) ?? "<Audio 1>",
        owner: voice.ownerParam
          ? String(values[voice.ownerParam] ?? "").trim()
          : "",
        marker: voice.marker,
      }))
      // Wiring order, whatever order the slots were declared in: the opener
      // below is whichever recording the generated audio starts after.
      .sort((a, b) => audioNumber(a.label) - audioNumber(b.label));
    if (present.length === 0) return "";

    const two = present.length > 1;
    const names = present.map((voice) => voice.label).join(" and ");
    // The recording the generated audio starts right after — see above.
    const opener = present[present.length - 1];
    const openerSpeaker = opener.owner
      ? `${opener.owner}, whose voice is ${opener.label}`
      : `the speaker ${opener.label} belongs to`;

    const owners = present
      .map((voice) =>
        voice.owner
          ? `${voice.label} is the voice of: ${voice.owner}. The user has said so, and it is not yours to reassign.`
          : `${voice.label}: the user has not said whose voice it is. It belongs to one speaker, whoever the scene makes it — ${
              !two
                ? "a referenced subject who speaks before anyone else does, or failing that the one who speaks most"
                : voice === opener
                  ? "the referenced subject who speaks first"
                  : `a referenced subject other than ${opener.label}'s`
            }. Pick one and hold to it.`,
      )
      .join("\n");

    const markers = present
      .filter((voice) => voice.marker)
      .map(
        (voice) =>
          `${voice.label}: ${voice.marker} - its vocal timbre guides the dialogue delivery of ${voice.owner || "[the one speaker it belongs to]"} without copying the recording.`,
      );

    return `${two ? "TWO VOICE REFERENCES HAVE BEEN ATTACHED" : "A VOICE REFERENCE HAS BEEN ATTACHED"}

The user has supplied ${two ? `two recordings, each of a different person's voice, and the model is given them directly, as ${names}` : `a recording of a voice, and the model is given it directly, as ${names}`}. You have not heard ${two ? "them" : "it"}, you do not know whose voice ${two ? "either one is" : "it is"} beyond what you are told here, and you are not being asked to describe how ${two ? "they sound" : "it sounds"}.

What ${two ? "each" : "it"} is for is the sound of one person, not the sound of the scene: their timbre, their accent, their pitch and their pacing — and nothing about the room, the score or anything else that is audible.

WHOSE VOICE

${owners}

${two ? "BINDING EACH TO ONE SPEAKER" : "BINDING IT TO ONE SPEAKER"}

In subject_definitions, ${two ? "each takes" : "it takes"} a line naming it the voice-timbre reference for one speaker, with that speaker's global speaker ID — the ID they carry in detailed_description, not a numbering of its own:

${present[0].label} is the voice-timbre reference for <Subject 1> (S1).

Where the speaker is not a referenced subject, a stable description stands in for the subject label: "${present[0].label} is the voice-timbre reference for the man at the counter (S2)." ${two ? "The two voices go to two different speakers, never the same one." : ""}

In retention_analysis, ${two ? "each takes" : "it takes"} a line with an audio marker, and the reason after the marker names the one subject whose delivery it guides — by label or description, and without a speaker ID, which that section never carries.${markers.length > 0 ? ` Where you are not told the marker further down, it is this:\n\n${markers.join("\n")}\n\nwith the subject being the one this voice actually belongs to.` : ""}

In detailed_description, every line that speaker says carries the voice with it:

The young man <Subject 1> (S1), his voice that of ${present[0].label}, says: <d>[English] ...</d>

If nobody on screen is the speaker, it is a narrator or an off-screen voice, written with the voiceover phrasing the grammar gives.

Because you have not heard ${two ? "them" : "it"}, write no description of what ${two ? "a referenced voice" : "that voice"} is like: no age, no gender, no accent, no register, no adjective of any kind for it, beyond what the user's own text says. The model has the recording and you do not — a description you invented is a second voice competing with the one it was handed. This holds for the referenced ${two ? "speakers" : "speaker"} only.

ONE VOICE, ONE SPEAKER

The model's habit is to spread a voice reference across every voice in the scene. Leave it no room to:

Cite ${names} only in ${two ? "each one's own speaker's" : "that speaker's"} definition, retention line, and own lines of dialogue. Never beside anyone else — not even to say it does not apply to them. "Not ${present[0].label}" written next to another character is still that label next to that character, and the model reads the nearness, not the negation. If the user's text says which voice someone does *not* have, carry the intent and leave the label out.

Everyone else who speaks is voiced from text. At their first line, give each of them a concrete voice of their own — age, gender, pitch, timbre, pace, and an accent where one belongs — chosen to contrast plainly with ${two ? "every referenced speaker" : "the referenced speaker"}, and taken from the user's text wherever they have described it. Then repeat a short form of it, two or three words, on every later line of theirs: "The older man (S2), his thin, nasal voice rising, says: ...". No line of theirs goes out with only a speaker ID to go on. Say what their voice is, never what it is not.

While one speaker talks, a listener on screen keeps their mouth closed — say so where both are in frame.

${
  two
    ? `The first line of dialogue is ${openerSpeaker}. This is not a preference. The model is handed ${names} in that order and the speech it generates starts right where ${opener.label} ends, so whoever speaks first comes out in ${opener.label} — if the other referenced speaker opens, the two voices swap, whatever the binding lines say. Never reorder or rewrite the user's own lines to get there — a reply cannot come before its question — but when the user's script opens on anyone else, ${opener.owner || "that speaker"} is given a word or two first, a greeting or a reaction, inside its own <d> tag. That short line counts against the dialogue budget like any other.`
    : `Where the scene allows it, the first line of dialogue is the referenced speaker's. Never reorder or rewrite the user's own lines to get there — a reply cannot come before its question — but when the user's script opens on someone else, the referenced speaker may be given a word or two first, a greeting or a reaction, inside its own <d> tag. That short line counts against the dialogue budget like any other.`
}

Nothing about a voice reference is a score. Do not write ${two ? "either" : "it"} into non_diegetic_music${labels.track ? ` — that is ${labels.track}'s, and it is a different reference` : ""}, and do not write ${two ? "either" : "it"} into overall_soundscape: speech belongs in the body.

In summary, add "audio reference" to the task-type prefix with " + ".`;
  };
}

/**
 * Where the audio the model is being handed came from, in the words the two
 * blocks below use to talk about it.
 *
 * Two graphs give H3 a piece of audio to work over and neither can hear it: one
 * takes a track the user attached, the other takes the soundtrack of the clip it
 * is remixing. Everything about what to do with the words is identical; what
 * differs is only what to call the thing they came out of, and naming it in one
 * place is what stops a graph telling the director about a track it was never
 * given.
 */
export interface WordsSource {
  /** The heading the words are appended under. Both blocks name it. */
  heading: string;
  /** How the source is referred to in prose — "the attached track". */
  phrase: string;
  /** What the user typed out, named — "its lyrics, or its script". */
  what: string;
  /**
   * What this changes about the director's own standing instructions, for a
   * director that has one this contradicts.
   *
   * Appended near the end of the block rather than left to position. An
   * appendix already lands after the director and would win an argument on
   * order alone, but a system prompt that plainly says two things and relies on
   * the second one being lower down is a worse instruction than one that says
   * which rule moved and why.
   */
  reconciles?: string;
}

export const TRACK_WORDS: WordsSource = {
  heading: "THE WORDS IN THE REFERENCE TRACK",
  phrase: "the attached track",
  what: "its lyrics, or its script",
};

/**
 * The recording attached to say how someone sounds, rather than what is heard.
 *
 * Only reached on the answers that reuse what was said. The case this slot is
 * *for* — take the voice, write new lines — has no use for a transcript, which
 * is why the control that holds these is hidden on it: see `audioKeepHidesWords`.
 */
export const VOICE_WORDS: WordsSource = {
  heading: "THE WORDS IN THE VOICE REFERENCE",
  phrase: "the attached voice reference",
  what: "what is said or sung in it",
};

export const CLIP_WORDS: WordsSource = {
  heading: "THE WORDS IN THE SOURCE CLIP",
  phrase: "the source clip",
  what: "what is sung or spoken in it",
  /**
   * REMIX_DIRECTOR tells the director to carry the source's speech over without
   * quoting it, and to write [unclear] rather than guess at a span it does not
   * know. Both of those exist because it has not heard the clip — which is true
   * of the sound and no longer true of the words.
   */
  reconciles: `This lifts one rule above and leaves the rest standing. "You have not heard the source, so preserving its dialogue almost never means quoting it" was written for a director that had not been told the words. You have been. So write them out rather than leaving them to <Audio 1>, and write no [unclear] spans for anything covered here — quoting the source's speech and preserving it are not in tension when the quote is exact, which is the whole reason the user typed it.

Speaker IDs are the exception to the paragraph before this one, and this director's own rule wins: someone on screen who actually produces the voice gets an (Sx); a voice that is only <Audio 1> being audible — a lyric inside reused music, a broadcast under the scene — is cited as <Audio 1> and gets no ID at all.`,
};

/**
 * The words the model's audio has to agree with, in the two places they go.
 *
 * Returned as a pair rather than built separately because they are two halves of
 * one thing: the text goes in the prompt, and the block that tells the director
 * what that text is names the same heading. Built apart, a graph could append
 * the words under one heading and point the director at another — which reads
 * fine in both files and leaves the director looking for something that is not
 * there.
 */
/**
 * The brief for a track locked in as the video's soundtrack.
 *
 * The audio half of the latent is the track itself under a zero noise mask, so
 * the sampler generates the picture and nothing else. That settles every audio
 * question the format asks — it is MiniMax's own `fully_copy`, "the complete
 * source audio serves as the target video's complete final audio track" — and
 * turns the two audio fields into statements of fact rather than requests:
 * an ambience written into overall_soundscape is a sound the model is asked
 * for and cannot make.
 *
 * What is left for the director is the picture, and the one thing in it the
 * track decides: whoever is singing is singing *this* vocal, at the times it
 * is sung. The director has not heard it, so it cannot place the words; the
 * model can, because it is reading the audio it is generating against.
 */
export function lockedTrackBlock(label: string): string {
  return `THE TRACK IS THE SOUNDTRACK

The music track ${label} is not only a reference this time. It has been laid into the video as its finished audio, exactly as it is, and the model generates the picture to go with it and no sound at all. Nothing you write can change, add to or remove a note of it.

So the audio parts of the format are settled, and you state them rather than design them:

In subject_definitions: "${label} is the supplied music track, reused 1:1 as the target video's complete final audio track."
In summary, the task-type prefix includes audio reuse: "[reference generation + audio reuse]".
In retention_analysis: "${label}: fully_copy - reused 1:1 as the target video's complete final audio track."
overall_soundscape is one sentence: the complete soundtrack is ${label}, and nothing is added to it. Describe no ambience, footsteps, rain or room tone — there is no audio being generated to carry them.
non_diegetic_music is one sentence: ${label} plays throughout. Name no genre, tempo, key or instrument.

You have not heard ${label}, so you do not know when its vocal comes in, what it says, or where its beats fall. The model does: it is generating against the audio itself. So time nothing to the music by the clock.

If anyone on screen performs the song, they perform ${label}'s own vocal. Give the performer a speaker ID, say they sing in sync with ${label}, and direct the performance — breath, effort, posture, the way they move with the music, where they look. Write no lyric of your own: words in the prompt that are not the ones in the track ask the model for a vocal it is not going to hear. The words block below, when there is one, is the exception, and says what to do with them.

If nobody on screen performs it, the song plays over the picture and no one's lips move to it — say so in the opening exclusion: "No one on screen sings or speaks."

Whatever is on screen should belong to music: movement that rides the rhythm and energy that rises and falls with it. Since you cannot know where a beat falls, prefer one continuous shot with a camera move to a cut you would be placing blind; a cut still takes its time, as the grammar requires.`;
}

export function wordsBlocks({
  sourceParam,
  wordsParam,
  source,
  when,
}: {
  /** The control holding the audio. No audio, no words — see `words` below. */
  sourceParam: string;
  /** The control holding what the user typed out. */
  wordsParam: string;
  source: WordsSource;
  /**
   * A further condition on the words being wanted at all.
   *
   * For the graph that also asks what the recording contributes: these blocks
   * exist so the model does not sing its own words over speech it cannot hear,
   * which is a problem only while that speech is being reused. Told to write
   * the audio fresh, or to take the voice and not the words, a transcript of
   * the old ones is not merely unnecessary — it is the prompt carrying the very
   * lines the rest of the brief says to replace.
   */
  when?: (values: Record<string, ParamValue>) => boolean;
}): { prompt: PromptAppendix; director: DirectorAppendix } {
  /**
   * Only when there is audio to have words. The control that holds them is
   * revealed by the source, but a value someone typed and then removed the
   * source from is still in the submission, and a lyric sheet for audio this run
   * is not being given is words the model would perform over silence.
   */
  const words = (values: Record<string, ParamValue>): string => {
    if (!String(values[sourceParam] ?? "").trim()) return "";
    if (when && !when(values)) return "";
    return String(values[wordsParam] ?? "").trim();
  };

  return {
    /**
     * The words themselves, appended to the prompt the video model reads.
     *
     * They go here rather than only into the director's instructions because
     * this is the one path that survives **Send my prompt as written**: with the
     * rewrite off there is no director to carry them, and the model would be
     * handed audio it has to sing over with no idea what the words are. The
     * director gets them the same way — its brief is this text — and the block
     * below is what tells it what to do with them.
     *
     * Verbatim, under a heading, and nothing else done to them. Wrapping them in
     * `<d>` tags here would be this app inventing a language tag it has not been
     * told, which the grammar is explicit that the text has to agree with.
     */
    prompt: (values) => {
      const lyrics = words(values);
      if (!lyrics) return "";

      return `${source.heading}

These words are performed in ${source.phrase}, in this order:

${lyrics}`;
    },

    /**
     * What to do with them, for the director.
     *
     * The director has not heard the audio — it is shown pictures and nothing
     * else — but it has been told what is *said* in it, and that is the one
     * thing about the sound it can state exactly. The model generates a
     * soundtrack over the reference it was handed; asked to do that with no
     * words, it invents its own, and what comes back is a vocal that does not
     * match the recording.
     *
     * The rules are all about not paraphrasing. Every one of them is a way the
     * output stops agreeing with the audio it is supposed to sit under.
     */
    director: (values) => {
      if (!words(values)) return "";

      return `THE WORDS OF THE AUDIO ARE KNOWN

The user has typed out what is performed in ${source.phrase} — ${source.what} — and those words are at the end of their prompt under ${source.heading}. You still have not heard it. What you have is the text of it, and it is exact.

Put those words into detailed_description as what is performed, inside <d> tags, with the language tag that matches the language they are actually written in. Copy them character for character. Do not translate, paraphrase, correct, tidy, complete or extend them, and do not write a single word of your own for this performance: the model is being handed the recording and the words at the same time, and text that disagrees with the recording asks it for two different vocals at once.

Bracketed section tags — [Verse], [Chorus], [Intro], [Instrumental] and the like — are structure rather than words. Keep them out of the <d> tags and out of anyone's mouth. They tell you where the song changes, which is worth knowing when you decide where to cut.

Use only as many of the words as fit the length of this video, in the order they are given and starting from the first line. A clip of a few seconds carries a line or two. Do not speed anyone up, and do not cram a whole lyric sheet into a short clip — the rest of the song is simply not in this video.

Give the performance a speaker ID like any other voice. If someone on screen is singing or speaking them, that is who carries them, and the performance belongs in the action as well as in the tag — mouth, breath, effort, timing. If nobody on screen is performing, the words are still heard: write them as an off-screen vocal rather than dropping them.

Where the user's own text asks for different words, theirs win: they are changing the line, and what is written here is what they are changing it from.
${source.reconciles ? `\n${source.reconciles}\n` : ""}
None of this makes the video about the words. What is on screen is still the user's prompt and the references — this settles what is heard over it.`;
    },
  };
}

/**
 * The control the words are typed into.
 *
 * Shared because the two graphs that have audio to describe want the same box —
 * the same generous limit, the same eight rows, the same tagged placeholder — and
 * differ only in what to call the audio it belongs to.
 *
 * 6000 characters is the music workflow's own lyrics limit, so a sheet written
 * there fits here without being trimmed at the boundary between two of this
 * app's own controls.
 */
export function wordsParam({
  id,
  label,
  help,
  hint,
  group,
  placeholder = "[Verse]\nthe words as they are sung",
  revealedBy,
  hiddenBy,
  targets,
}: {
  id: string;
  label: string;
  help: string;
  /** See `ParamBase.hint`. */
  hint?: string;
  /**
   * What the empty box shows. Defaults to a lyric sheet, which is what the two
   * music-shaped slots want — a voice reference is more often speech, and a
   * section tag in the placeholder is an invitation to write one where it does
   * not belong.
   */
  placeholder?: string;
  /** Whichever section the audio it describes is in — it belongs beside it. */
  group: string;
  /**
   * The control holding the audio: no audio, nothing to have words. A list
   * where something further has to hold too — on the graph that also asks what
   * that audio contributes, the words are only wanted while its speech is being
   * reused.
   */
  revealedBy: ParamCondition | ParamCondition[];
  /**
   * And what stands it down again. For the graph that asks what the recording
   * contributes: the answers that write new words have no use for the old ones.
   */
  hiddenBy?: ParamCondition | ParamCondition[];
  targets: ParamTarget[];
}): ParamDef {
  return {
    id,
    label,
    type: "textarea",
    rows: 8,
    default: "",
    placeholder,
    maxLength: 6000,
    help,
    hint,
    group,
    revealedBy,
    hiddenBy,
    targets,
  };
}

/**
 * Turns those choices into the director's marching orders.
 *
 * Written as an instruction about what to *do* with each picture rather than as
 * a report of what the user clicked, because the director is being told how to
 * fill in two sections of the format, not being kept informed.
 *
 * A slot with no image contributes nothing — the graph's `finalize` deletes the
 * loader in that case, and describing a picture the model was never given is
 * how a phantom second subject gets into the scene. Both sides read the count
 * off `leadingReferences`, so what is described here is exactly what is wired.
 *
 * No pictures at all is the one case that is not silence: on a graph that can
 * run on a reference track alone, the director has to be told there is nothing
 * to cite, or it writes the citations its format calls for anyway.
 */
export function referenceFacets(
  count: number,
  {
    otherVisualReference,
  }: {
    /**
     * Whether this run hands the model something else to look at — a reference
     * video, on the graph that takes one.
     *
     * Only consulted when there are no pictures, and only to decide which way
     * that silence is broken. "There is nothing to cite" is true either way;
     * "every subject is invented from the user's text" is true only when the
     * model really was shown nothing, and saying it over an attached video
     * would talk the director out of the one reference it has.
     */
    otherVisualReference?: (values: Record<string, ParamValue>) => boolean;
  } = {},
): DirectorAppendix {
  return (values) => {
    const lines: string[] = [];
    const filled = leadingReferences(values, count);
    const styles = styleReferences(values).filter((index) => index <= filled);

    for (let index = 1; index <= filled; index += 1) {
      const mode = keepMode(values[keepParamId(index)]);
      const restyled = styles.length > 0 && "restyled" in mode ? mode.restyled : null;
      const { facets, marker, note } = restyled ?? mode;
      const released = restyled
        ? ` Its subject style is released too, to ${pictureList(styles)}: render this subject in that picture's medium and manner, not the one it has here. Its line in retention_analysis reads: "<Subject N> (appears in [Shot 1]): partially_preserved - ${facets} are retained; subject style is released to ${pictureList(styles)}, whose medium this subject is drawn in."`
        : "";
      lines.push(
        `<Picture ${index}>: keep ${facets}. Its marker in retention_analysis is ${marker}. ${note}${released}`,
      );
    }

    // No pictures at all, which only the graph that also takes a reference
    // track can reach. Silence would leave the director writing the <Picture 1>
    // citations its format always calls for at a model that was given none, so
    // this says the opposite of what the block below says rather than nothing.
    if (lines.length === 0) {
      // A reference video is still something to look at, so the second
      // paragraph is the one that has to change: the citations are equally
      // forbidden, but the subjects are not invented from nothing.
      if (otherVisualReference?.(values)) {
        return `THERE ARE NO REFERENCE IMAGES

No still has been attached. Do not cite <Picture 1> or any other picture, do not write a subject_definitions line that refers to one, and do not describe anyone or anything as being "in" an image you were shown — there are no pictures among your references.

What you were given to look at instead is described below, along with what it does and does not contribute.`;
      }

      return `THERE ARE NO REFERENCE IMAGES

Nothing has been attached for you to look at. Do not cite <Picture 1> or any other picture, do not write a subject_definitions line that refers to one, and do not describe anyone or anything as being "in" an image you were shown — you were shown none.

Every subject in this video is invented from the user's text. Define each one from that text and describe it fully enough to be built from nothing.`;
    }

    return `WHAT EACH REFERENCE IS FOR

The user has said, per image, which facets it controls. This is not a hint to weigh against the prompt — it decides what each subject_definitions line may claim and which marker that label takes in retention_analysis.

${lines.join("\n\n")}

Where the user's own text says something more specific about a picture, follow the text for the detail and these settings for the facets: the text can tell you which coat, this tells you whether the coat is preserved at all. If the two genuinely contradict each other, the user's text wins — they wrote it more recently than they set a dropdown.`;
  };
}

/**
 * What an attached recording contributes to the audio that gets generated.
 *
 * H3's format carries its own markers for this, separate from the ones a
 * picture takes: `fully_copy`, `partially_copy`, `reference`, `weak_reference`.
 * REMIX_DIRECTOR already writes one — it infers which from how sweeping it
 * judges the request to be, which is a guess about intent made from the prompt
 * alone. This control is the user saying it outright instead.
 *
 * The options are roles rather than amounts, which is how MiniMax's own
 * guidance frames a reference: "tell the model what to take from it", with
 * voice referencing described as guiding timbre and delivery while the words
 * come from the prompt. There is no documented dial for degree of reuse, so
 * offering one would be inventing a control the model does not have.
 */
const AUDIO_KEEP_MODES = {
  exact: {
    label: "Keep it exactly — same words, same voices, same music",
    marker: "fully_copy",
    reusesWords: true,
    note: "Dialogue, delivery, music and ambience all carry over as they are. Change only what the transformation makes impossible — a new location or a new medium changes what a scene sounds like even when nothing was said about audio.",
  },
  voice: {
    label: "Same voices, new words",
    marker: "partially_copy",
    reusesWords: false,
    note: "What carries over is how it is spoken: the timbre, the accent and the pacing. The words do not. Write the lines the target video needs, inside <d> tags, and give each of them to the voice of the person who spoke in the reference — a voice speaks only its own speaker's lines, and anyone the reference never had speaking gets a voice of their own. Its music and room carry over too.",
  },
  words: {
    label: "Same words, new voices",
    marker: "partially_copy",
    reusesWords: true,
    note: "The lines survive and everything about how they sound does not — a different speaker, a different delivery, whatever the new scene calls for. Write the lines out inside <d> tags and say plainly that the voice performing them is the scene's rather than the reference's.",
  },
  speech: {
    label: "New words and voices — music and room carry over",
    marker: "partially_copy",
    reusesWords: false,
    note: "The score and the ambience survive; nothing of the speech does. Write the lines the target video needs, inside <d> tags, and do not describe the reference's own speech as reused or audible.",
  },
  none: {
    label: "Nothing — write the whole soundtrack fresh",
    marker: "weak_reference",
    reusesWords: false,
    note: "The audio of the target video owes the recording nothing — not its words, not its voices, not its music, not its room. Do not describe anything from it as reused, audible or carried over, and write the soundscape, the score and any speech entirely from the user's text and what is on screen.",
  },
} as const;

type AudioKeepMode = keyof typeof AUDIO_KEEP_MODES;

/**
 * The answers that reuse what was said, for the control that asks the user to
 * type it out.
 *
 * Derived from the modes rather than listed, so a sixth answer cannot be added
 * without deciding this about it. Returned as `hiddenBy` conditions because
 * "any one of these hides it" is what that field means, and two of the five
 * answers keep the words — which `revealedBy` could not say without a value
 * list it does not have.
 */
export function audioKeepHidesWords(param: string): ParamCondition[] {
  return Object.entries(AUDIO_KEEP_MODES)
    .filter(([, mode]) => !mode.reusesWords)
    .map(([value]) => ({ param, is: value }));
}

/** Whether this submission reuses the words in the recording. */
export function audioKeepReusesWords(
  values: Record<string, ParamValue>,
  param: string,
  fallback: AudioKeepMode,
): boolean {
  return audioKeepMode(values[param], fallback).reusesWords;
}

const audioKeepKey = (
  value: ParamValue | undefined,
  fallback: AudioKeepMode,
): AudioKeepMode => {
  const key = String(value ?? fallback);
  return Object.hasOwn(AUDIO_KEEP_MODES, key) ? (key as AudioKeepMode) : fallback;
};

const audioKeepMode = (
  value: ParamValue | undefined,
  fallback: AudioKeepMode,
): (typeof AUDIO_KEEP_MODES)[AudioKeepMode] =>
  AUDIO_KEEP_MODES[audioKeepKey(value, fallback)];

/** The "what to keep" control for an attached recording. */
export function audioKeepParam(
  director: ParamTarget,
  {
    id,
    label,
    fallback,
    revealedBy,
    help,
    group,
  }: {
    id: string;
    label: string;
    /** What this graph means by leaving it alone. */
    fallback: AudioKeepMode;
    revealedBy?: ParamCondition | ParamCondition[];
    help?: string;
    /** Where it sits. Beside the thing it describes, which differs per graph. */
    group?: string;
  },
): SelectParam {
  return {
    id,
    label,
    type: "select",
    default: fallback,
    options: Object.entries(AUDIO_KEEP_MODES).map(([value, mode]) => ({
      value,
      label: mode.label,
    })),
    help:
      help ??
      "What the attached sound contributes. Turn it down to have the audio change with the picture.",
    group: group ?? "References",
    revealedBy,
    targets: [director],
  };
}

/**
 * What to tell the director about that choice.
 *
 * Written as a block that *lifts* rules rather than one that sits beside them,
 * because REMIX_DIRECTOR spends a page on preserving <Audio 1> by default and
 * an appendix that merely disagreed would be a director told two things. Same
 * reasoning, and the same shape, as `WordsSource.reconciles`.
 */
export function audioKeep({
  param,
  fallback,
  attached,
  label = "<Audio 1>",
  about,
  overrides = {},
}: {
  param: string;
  fallback: AudioKeepMode;
  /**
   * A different marker or note for some answers on this slot.
   *
   * The grid was written for a mixed recording, where "same voices, new words"
   * really does copy layers of it — the music and the room — and
   * `partially_copy` says so. On a slot that holds one person's voice and
   * nothing else, that answer copies no signal at all: MiniMax's format calls
   * voice timbre `reference`, and `partially_copy` there asks for part of the
   * recording to be played.
   */
  overrides?: Partial<Record<AudioKeepMode, { marker?: string; note?: string }>>;
  /** Whether there is any attached sound this run. No sound, nothing to say. */
  attached: (values: Record<string, ParamValue>) => boolean;
  /**
   * What this particular recording *is*, for a slot the grid's wording does not
   * quite fit.
   *
   * The five answers were written for a soundtrack — a mixed recording with
   * speech over music in a room — and four of them say the music and the room
   * carry over. A bare voice reference has neither, so on that slot the note is
   * describing something that is not in the file.
   *
   * Appended inside this block rather than written above it, because this block
   * outranks what is above it by its own terms: a correction that sat outside
   * would be the thing being overruled.
   */
  about?: string;
  /**
   * What the recording is called in the format.
   *
   * A function where the number depends on what else this run carries — on the
   * graph that takes three kinds of audio, a voice reference is <Audio 1>,
   * <Audio 2> or <Audio 3> depending on which of the others are attached, and
   * the marker has to land on the label the model was actually given. Remix has
   * exactly one recording and passes the string.
   */
  label?: string | ((values: Record<string, ParamValue>) => string);
}): DirectorAppendix {
  return (values) => {
    if (!attached(values)) return "";
    const key = audioKeepKey(values[param], fallback);
    const mode = { ...AUDIO_KEEP_MODES[key], ...overrides[key] };
    const name = typeof label === "function" ? label(values) : label;

    return `WHAT ${name} CONTRIBUTES

The user has said what the attached sound is for, and this decides its marker: ${name} is ${mode.marker}. ${mode.note}

This setting outranks anything above about preserving or reusing that recording, including any marker a judgement about how sweeping the request is would otherwise have produced. Where the two disagree, this is the answer — it is what the user asked for, and the rest was inferred.
${about ? `\n${about}\n` : ""}
You have not heard it, so none of this is a description of what is in it. It decides what you may say is carried over, and nothing about what that sounds like.`;
  };
}

/**
 * What to say when a reference video has been attached.
 *
 * The director is shown a handful of frames sampled across the clip, appended
 * to the batch of reference pictures. That is the whole reason this block has
 * to exist rather than the video passing silently: REFERENCE_DIRECTOR promises
 * that the images it sees are <Picture 1>, <Picture 2> and so on in order, and
 * the sampled frames break that promise by arriving in the same batch. They
 * are the same clip seen at intervals, not five more pictures, and a director
 * left to guess writes five phantom subjects.
 *
 * The rest of it is the distinction this workflow turns on and Remix does not
 * have to make. There, the clip *is* the video being rebuilt and the director
 * is told to preserve it. Here it is one reference among several, and a
 * director carrying Remix's instinct would reproduce the clip's own edit
 * instead of building the scene the user asked for.
 *
 * Reads the submission rather than taking booleans, on the same terms as every
 * other appendix here.
 */
export function referenceVideo({
  videoParam,
  audioParam,
  keepParam,
  slots,
  labelsFor,
}: {
  /** The control holding the clip. Nothing to say without one. */
  videoParam: string;
  /** The toggle deciding whether the clip's own soundtrack goes with it. */
  audioParam: string;
  /** The select saying what the clip pins. See referenceVideoKeepParam. */
  keepParam: string;
  /** How many picture slots the graph wires, for counting the filled ones. */
  slots: number;
  /**
   * What this run's audio is called — see `audioLabels`. Passed rather than
   * worked out here: a soundtrack renumbers every standalone audio below it,
   * and there are two of those now, so the arithmetic belongs in the one place
   * all three appendices read.
   */
  labelsFor: AudioLabelsFor;
}): DirectorAppendix {
  return (values) => {
    if (!String(values[videoParam] ?? "").trim()) return "";

    const pictures = leadingReferences(values, slots);
    const soundtrack = isSet(values[audioParam]);
    const labels = labelsFor(values);
    const mode = videoKeepMode(values[keepParam]);

    /**
     * What the soundtrack pushed down, named. Empty when it pushed nothing —
     * which is the common case, and the sentence reads better without it.
     */
    const renumbered = [
      labels.track ? `the separately attached music track is ${labels.track}` : "",
      labels.voice ? `the voice reference is ${labels.voice}` : "",
    ].filter(Boolean);

    // Where the frames sit in the batch, said in terms of what the director is
    // looking at rather than in terms of the graph.
    const placement =
      pictures === 0
        ? `The images you are shown are all frames sampled evenly across it, in playback order.`
        : `After the ${pictures === 1 ? "reference picture" : `${pictures} reference pictures`}, you are shown a handful of further images. Those are frames sampled evenly across <Video 1>, in playback order.`;

    /**
     * The soundtrack's own paragraph, and the one place the numbering has to be
     * spelled out for the reader. References are presented as images, then each
     * video preceded by its own soundtrack, then the standalone audios — 1-based
     * per type — so a soundtrack takes <Audio 1> and pushes everything else
     * down. `audioLabels` does the arithmetic; this says it out loud, because it
     * is the one place the director could get the numbers backwards.
     */
    const sound = soundtrack
      ? `THE CLIP'S SOUNDTRACK IS ATTACHED

Its audio has been given to the model along with its picture, as ${labels.soundtrack}${renumbered.length ? `, which also means ${renumbered.join(" and ")}` : ""}. You have not heard any of them and you are not being asked to describe them.

So do not invent a score to sit over the one the model already has: write non_diegetic_music as deference, saying that the music is what the reference carries, and name no genre, tempo, key or instrument you have not been told. Sound that belongs to the new scene is still yours to write in overall_soundscape, and it should be sparse enough to sit under a reference rather than compete with one.

If the user has asked for particular words to be spoken, write them anyway and write them fully. The reference is not a reason to leave dialogue out — it is a reason to say plainly, in overall_soundscape, that the new speech is what is heard.`
      : `THE CLIP'S SOUNDTRACK IS NOT ATTACHED

The model has been given the clip's picture and none of its sound. Do not cite <Video 1> as a source of audio, do not write that anything from it is audible, and do not refer to a soundtrack it was not given.

overall_soundscape and non_diegetic_music are written for the new scene, from the user's text and from what is on screen, exactly as they would be with no video attached at all.`;

    return `A REFERENCE VIDEO HAS BEEN ATTACHED

The user has supplied a clip as a reference. The model is given it as <Video 1>.

${placement} They are one clip seen at intervals, not further pictures: they have no <Picture N> number of their own, and citing one as a picture invents a reference that does not exist. Read them together, as motion, and take their number as an artefact of sampling rather than as anything about the clip.

THE VIDEO BEING MADE IS THE ONE THE USER DESCRIBED

This is the rule that outranks everything else here. The user's text says what the target video is; the clip is a reference brought into it, not the thing being edited. The target is a new scene, not a re-cut of the clip — so do not carry the clip's shot structure, its edit or its camera moves into the description unless the text asks for exactly that, and do not treat what happens in it as what happens in the video you are writing.

Where the user's text describes a subject, a setting or a style the clip does not contain, the text wins outright and the clip does not become that subject. A clip of a person does not make the video about that person when the text asks for someone else; say what the clip actually contributes, per the setting below, and build the rest from the text.

WHAT THE CLIP CONTRIBUTES

The user has said what it pins: keep ${mode.facets}. Its marker in retention_analysis is ${mode.marker}. ${mode.note}

A clip does not pin identity. It carries motion, camera, grade and grain. A face, a build and a costume come from a reference picture or from the user's own words, never from <Video 1> — so do not write that anyone in this video looks like whoever appears in the clip, and do not describe them from it.

So <Video 1> takes its own line in subject_definitions, saying what it provides rather than who is in it, and naming only the facets above:

${mode.example}
${
  pictures > 0
    ? `
With pictures attached as well, the two are combined by transfer: the subject comes from the picture and the movement comes from the clip. "Transfer the two-step turn from <Video 1> to the woman in <Picture 1>, preserving her identity."
`
    : ""
}
A reference clip drags the look of the source with it whether or not it was asked to. Where the user's text calls for lighting, a palette or a style the clip does not have — a different time of day, a different medium, a different era — write that look explicitly and firmly in the style line before [Shot 1], and do not also describe the clip's own grade. The two cannot both be had, and the one the user typed is the one that wins.

In summary, add "video reference" to the task-type prefix with " + ".

Only as much of the clip as the target video is long reaches the model, cut from the end, so a clip longer than the video you are writing stops partway through. Treat what you are shown as a sample of how something looks and moves rather than as a scene with a beginning and an end: do not write the target video's structure around the order things happen in it, and do not build toward something that happens late in a long clip.

${sound}`;
  };
}

/**
 * Every aspect ratio ComfyUI's `ResolutionSelector` offers, in its own order
 * and spelled exactly as it spells them — a queued COMBO value is validated
 * against that list, so these strings are the interface and not labels.
 *
 * Declared in full rather than left to `optionsFrom` to discover, because a
 * declared list is not documentation: it is what the control falls back to when
 * the live lookup fails, and the lookup fails for the most ordinary reason
 * there is. ComfyUI answers `/object_info` on the same loop it generates on, so
 * a busy machine is a slow one to ask, and a failure is cached for a minute.
 * With one entry declared, that minute is a run the user cannot choose the
 * shape of; with all of them, it is a dropdown that is merely not verified.
 */
export const ASPECT_RATIOS = [
  "1:1 (Square)",
  "2:3 (Portrait Photo)",
  "3:2 (Photo)",
  "3:4 (Portrait Standard)",
  "4:3 (Standard)",
  "9:16 (Portrait Widescreen)",
  "16:9 (Widescreen)",
  "21:9 (Ultrawide)",
] as const;

/**
 * The output shape control, for the graphs that choose one.
 *
 * Only two do. Image to Video, Extend and Remix all take their dimensions from
 * what was handed to them — the upload's shape, the last frame's, the clip's —
 * so a control there would be offering a choice the graph then overrules.
 */
export function aspectRatioParam(node: string): SelectParam {
  return {
    id: "aspect_ratio",
    label: "Aspect ratio",
    type: "select",
    default: "9:16 (Portrait Widescreen)",
    options: ASPECT_RATIOS.map((value) => ({ value, label: value })),
    optionsFrom: { node, input: "aspect_ratio" },
    group: "Output",
    targets: [{ node, input: "aspect_ratio" }],
  };
}

export function samplingParams(
  ids: Pick<MinimaxNodeIds, "noise" | "scheduler">,
  {
    steps = 12,
    pinSteps,
  }: {
    /** The remix graph runs fewer steps than the rest. */
    steps?: number;
    /**
     * A control that takes the step count out of the user's hands while it is
     * set — see `pinnedBy`.
     *
     * Nothing uses it now. Reference to Video's references did, back when the
     * weights they need were declared as part of the four-step form; they load
     * on their own trigger since, so the count is the user's again. Kept
     * because the mechanism is sound and the next graph to need it should not
     * have to rebuild it.
     */
    pinSteps?: ParamPin;
  } = {},
): ParamDef[] {
  return [
    {
      id: "seed",
      label: "Seed",
      type: "seed",
      default: -1,
      help: "Reuse one to get the same take again, at the same frame size and length. Change either and the same seed makes a different take, so try ideas with fewer steps rather than a smaller frame.",
      group: "Sampling",
      targets: [{ node: ids.noise, input: "noise_seed" }],
    },
    {
      id: "steps",
      label: "Steps",
      type: "slider",
      default: steps,
      min: 4,
      max: 60,
      step: 1,
      group: "Sampling",
      pinnedBy: pinSteps,
      targets: [{ node: ids.scheduler, input: "steps" }],
    },
  ];
}

/**
 * A block of instruction appended to a director, derived from the whole
 * submission rather than from one control. Returns "" when it has nothing to
 * say, which is how an appendix opts out — an unused second reference has no
 * facets worth describing.
 */
export type DirectorAppendix = (values: Record<string, ParamValue>) => string;

/**
 * The one target every control that shapes the director's instructions writes.
 *
 * Several of them do: the duration always, and on the reference graph the
 * per-reference facet selects. They cannot each append their own piece, because
 * a target write is an assignment and the last one would clobber the rest. So
 * instead every one of them writes the *whole* instruction, assembled from the
 * complete submission — identical strings from identical inputs, which makes
 * the order they run in irrelevant and the number of contributors free.
 *
 * That works only because applyParams resolves every value before it writes any
 * target. See the comment there.
 */
export function directorTarget(
  ids: Pick<MinimaxNodeIds, "director">,
  director: string,
  appendices: DirectorAppendix[] = [],
  /**
   * What the director is told about how long the result runs. Defaults to the
   * video wording, which is what every H3 graph wants; the music graph passes
   * its own, because a track's length constrains a section timeline rather than
   * a shot list and the video block would be describing the wrong thing.
   */
  length: DirectorAppendix = lengthBlock,
): ParamTarget {
  return {
    node: ids.director,
    input: "system_prompt",
    transform: (_value, values) =>
      assembleDirector(director, values, appendices, length),
  };
}

/**
 * Director, then whatever the submission adds to it.
 *
 * Appended rather than interpolated so the directors stay readable as prose and
 * can be diffed against the ComfyUI exports they came from.
 *
 * The length lands last deliberately — it is the hardest constraint in the
 * whole instruction, every shot timing and every line of dialogue has to fit
 * inside it, and the end is where an instruction is most likely to be obeyed.
 * Appendices go above it.
 */
function assembleDirector(
  director: string,
  values: Record<string, ParamValue>,
  appendices: DirectorAppendix[],
  length: DirectorAppendix,
): string {
  const blocks = [director];

  for (const appendix of appendices) {
    const block = appendix(values).trim();
    if (block) blocks.push(block);
  }

  const lengthText = length(values).trim();
  if (lengthText) blocks.push(lengthText);

  return `${blocks.join("\n\n")}\n`;
}

/**
 * How long the finished video is.
 *
 * Found by param id rather than passed in, because which of the two it is is
 * already decided by which duration control the workflow declared: a graph that
 * sets its own length has `duration`, one that measures a source clip has
 * `source_seconds`, and no graph has both. Renaming either param without
 * renaming it here would silently drop the length from the instruction, which
 * is what `pnpm check:workflows` now asserts against.
 */
function lengthBlock(values: Record<string, ParamValue>): string {
  if ("duration" in values) {
    return chosenLengthBlock(effectiveSeconds(Number(values.duration)));
  }
  if ("source_seconds" in values) {
    return clipLengthBlock(Number(values.source_seconds));
  }
  return "";
}

/**
 * `lengthBlock` with the shot plan after it, for the directors that build a
 * scene from nothing. `skip` leaves the plan out: a locked music track asks for
 * one shot, because the director can't hear where a cut would land.
 */
export function plannedLength(
  promptParamId: string,
  skip: (values: Record<string, ParamValue>) => boolean = () => false,
): DirectorAppendix {
  return (values) => {
    const length = lengthBlock(values);
    if (!length || skip(values)) return length;
    return `${length}\n\n${shotPlanBlock(effectiveSeconds(Number(values.duration)), String(values[promptParamId] ?? ""))}`;
  };
}

function chosenLengthBlock(seconds: number): string {
  return `THE LENGTH OF THIS VIDEO

The finished video is ${seconds.toFixed(2)} seconds long. That is already decided and the prompt cannot change it.

${LENGTH_RULES}`;
}

/** The remix variant, where the length is measured rather than chosen. */
function clipLengthBlock(seconds: number): string {
  if (!seconds) {
    return `THE LENGTH OF THIS VIDEO

The remix comes back at exactly the length of the source clip. You have not been told what that is.

So write no absolute times at all. Do not open a shot with a cut time, because you cannot know whether it falls inside the video. Prefer a single shot, and if the source clearly contains cuts, describe them in order and in relation to the action rather than by the clock.

Keep any dialogue you write short enough to be plausible in a clip of a few seconds.`;
  }

  return `THE LENGTH OF THIS VIDEO

The remix comes back at the same length as the source clip, which measures about ${seconds.toFixed(1)} seconds. That is approximate — it was read off the source rather than computed — so treat the last half-second as uncertain and do not place a cut near the very end.

${LENGTH_RULES}`;
}
