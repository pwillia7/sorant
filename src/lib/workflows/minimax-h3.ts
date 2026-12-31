import type { ComfyGraph } from "@/lib/comfy";
import { hideDirectorOnly } from "./director";
import { latentTailNodes } from "./latent-tail";
import { rewriteModelParam, rewriteNode } from "./rewrite-model";
import { scriptDirectorBlock, scriptNodes } from "./script-lines";
import { checkScriptLines, SCRIPT_PARAM, scriptParam } from "./script-param";
import type { ParamDef, WorkflowDef, TextParam } from "./types";
import {
  directorBypassFor,
  directorTarget,
  plannedLength,
  FRAME_EXPRESSION,
  durationParam,
  lookBlock,
  lookParam,
  h3Patches,
  h3ContentLora,
  h3StepSampler,
  h3Turbo,
  aspectRatioParam,
  literalPromptParam,
  promptParam,
  samplingParams,
  type MinimaxNodeIds,
} from "./minimax-common";
import { TEXT_DIRECTOR } from "./minimax-directors";

/**
 * MiniMax H3 text-to-video, with audio.
 *
 * Exported from ComfyUI verbatim. The node ids come from a flattened subgraph,
 * which is why most of them look like "105:104" — colons are fine, they are
 * just object keys.
 *
 * Three things about this graph are worth knowing before changing it:
 *
 * 1. The class is `MiniMaxH3ImageToVideo` but no image is wired in, so it runs
 *    in text-to-video mode. Leave the image input absent.
 * 2. Frame count is computed, not set. Node 105:111 holds a duration in
 *    seconds, and 105:107 converts it to frames via a formula that snaps to
 *    the nearest valid length. See FRAME_EXPRESSION below.
 * 3. The prompt is not written to the video node. What the user types goes to
 *    node 123, an LLM rewrites it into a shot-by-shot description (120/121),
 *    and only that expanded text reaches 105:104. So a one-line idea is a
 *    perfectly good prompt here — see TEXT_DIRECTOR in minimax-directors.
 */

/**
 * The user's lines, swapped in between the director and the model, as on
 * Reference to Video. A multi-scene video's scene with nothing to build from
 * renders here and names its lines by placeholder too. See script-lines.ts.
 */
const SCRIPT = scriptNodes(["121", 0]);

const graph: ComfyGraph = {
  ...SCRIPT.nodes,
  "92": {
    class_type: "SaveVideo",
    inputs: {
      filename_prefix: "video/MiniMax_H3",
      format: "auto",
      codec: "auto",
      video: ["105:91", 0],
    },
    _meta: { title: "Save Video" },
  },
  "115": {
    class_type: "ResolutionSelector",
    inputs: {
      aspect_ratio: "16:9 (Widescreen)",
      megapixels: 0.4,
      multiple: 32,
    },
    _meta: { title: "Resolution Selector" },
  },

  // The prompt-rewrite stage. 123 holds what the user typed, 121 expands it,
  // and 105:104 reads 121's output. Which model does the expanding is the
  // `rewrite_model` param below; the key is the gateway key on the ComfyUI
  // host, never one held here.
  //
  // The `system_prompt` is overwritten per run by the duration param, which
  // appends the finished video's length — H3's format needs it to place shot
  // cut times.
  "121": rewriteNode({
    prompt: ["123", 0],
    system: TEXT_DIRECTOR,
    title: "AI Gateway - Rewrite Prompt",
  }),
  "123": {
    class_type: "PrimitiveStringMultiline",
    inputs: { value: "" },
    _meta: { title: "Input Text (Prompt)" },
  },

  "105:11": {
    class_type: "VAELoader",
    inputs: { vae_name: "minimax_h3_video_vae_fp16.safetensors" },
    _meta: { title: "Load VAE" },
  },
  "105:24": {
    class_type: "VAELoader",
    inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" },
    _meta: { title: "Load VAE" },
  },
  "105:23": {
    class_type: "VAEDecodeAudio",
    inputs: { samples: ["105:14", 0], vae: ["105:24", 0] },
    _meta: { title: "VAE Decode Audio" },
  },
  "105:10": {
    class_type: "VAEDecode",
    inputs: { samples: ["105:14", 0], vae: ["105:11", 0] },
    _meta: { title: "VAE Decode" },
  },
  "105:17": {
    class_type: "KSamplerSelect",
    inputs: { sampler_name: "res_multistep" },
    _meta: { title: "KSamplerSelect" },
  },
  "105:9": {
    class_type: "BasicScheduler",
    inputs: {
      scheduler: "simple",
      steps: 20,
      denoise: 1,
      model: ["105:6", 0],
    },
    _meta: { title: "BasicScheduler" },
  },
  "105:14": {
    class_type: "SamplerCustomAdvanced",
    inputs: {
      noise: ["105:15", 0],
      guider: ["105:16", 0],
      sampler: ["105:17", 0],
      sigmas: ["105:9", 0],
      latent_image: ["105:104", 1],
    },
    _meta: { title: "SamplerCustomAdvanced" },
  },
  "105:16": {
    class_type: "BasicGuider",
    inputs: { model: ["105:6", 0], conditioning: ["105:104", 0] },
    _meta: { title: "Basic Guider" },
  },
  "105:6": {
    class_type: "UNETLoader",
    inputs: {
      unet_name: "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
      weight_dtype: "default",
    },
    _meta: { title: "Load Diffusion Model" },
  },
  "105:13": {
    class_type: "CLIPLoader",
    inputs: {
      clip_name: "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
      type: "minimax",
      device: "default",
    },
    _meta: { title: "Load CLIP" },
  },
  "105:15": {
    class_type: "RandomNoise",
    inputs: { noise_seed: 368623947151307 },
    _meta: { title: "RandomNoise" },
  },
  "105:91": {
    class_type: "CreateVideo",
    inputs: {
      fps: 24,
      bit_depth: 8,
      images: ["105:10", 0],
      audio: ["105:23", 0],
    },
    _meta: { title: "Create Video" },
  },
  "105:104": {
    class_type: "MiniMaxH3ImageToVideo",
    inputs: {
      // Through the script's swaps, so the user's lines reach the model word
      // for word. With no script they change nothing.
      prompt: SCRIPT.output,
      width: ["115", 0],
      height: ["115", 1],
      length: ["105:107", 1],
      clip: ["105:13", 0],
      vae: ["105:11", 0],
    },
    _meta: { title: "MiniMax H3 Image to Video" },
  },
  "105:107": {
    class_type: "ComfyMathExpression",
    inputs: {
      expression: FRAME_EXPRESSION(24),
      "values.a": ["105:111", 0],
    },
    _meta: { title: "Math Expression" },
  },
  "105:111": {
    class_type: "PrimitiveFloat",
    inputs: { value: 5 },
    _meta: { title: "Float (duration)" },
  },

  // The run's last 0.9 s of latents, for Extend to carry on from. See
  // latent-tail.ts.
  ...latentTailNodes("105:14"),
};

/**
 * Short on purpose. The rewrite stage turns a one-liner into the shot list,
 * camera and audio, so a fully storyboarded default would just be showing
 * users work they no longer have to do.
 */
const DEFAULT_PROMPT =
  "A courier sprints across a rain-slick rooftop at dusk and leaps the gap to the next tower, drones closing in behind her.";

const ids: MinimaxNodeIds = {
  // Node 123, not the video node: what the user types is the *input* to the
  // rewrite stage, and 105:104.prompt is a link now, not a value.
  prompt: { node: "123", input: "value" },
  director: "121",
  duration: "105:111",
  noise: "105:15",
  scheduler: "105:9",
};

/**
 * The single target every control that shapes the director's instructions
 * writes. Only the duration does here, but it is built the same way on every
 * graph so that adding a second contributor is a matter of passing this along
 * rather than of noticing that it needed to be.
 */
const director = directorTarget(ids, TEXT_DIRECTOR, [
  lookBlock,
  // Last: it overrides anything above that has the director write dialogue
  // of its own. Empty with no script.
  (values) => scriptDirectorBlock(values, SCRIPT_PARAM, "integrated_multimodal_description"),
], plannedLength("prompt"));

const bypass = directorBypassFor(ids);

const params: ParamDef[] = [
  {
    ...(promptParam(
      ids,
      DEFAULT_PROMPT,
      "One line is enough. A director model fills in the shots, camera and sound, and keeps whatever you do specify.",
      6,
    ) as TextParam),
    label: "What happens",
    hint: "One line is enough — a director writes the shots, camera and sound from it.",
  },
  scriptParam(director),
  literalPromptParam(),
  rewriteModelParam(graph, [ids.director]),

  durationParam(ids, director),
  lookParam(director),
  aspectRatioParam("115"),
  {
    id: "megapixels",
    label: "Frame size",
    type: "slider",
    default: 1,
    // 1, not 2: H3's native canvas is about 1 MP (1344×768 at 16:9), and
    // frames past it are slower without holding more detail. Cost grows
    // faster than the area — measured on a 3090 with turbo, 1 MP samples
    // about 3.3× as long per step as 0.5 MP, and 13 s about 1.7× as long as
    // 10 s — which is what the help says, in relative terms because the
    // seconds belong to whoever's card it is.
    min: 0.1,
    max: 1,
    step: 0.05,
    unit: "MP",
    hint: "Higher is sharper and slower. H3 uses about 1 MP at most.",
    help: "Higher is sharper, and slower — 1 MP takes about three times as long as 0.5 MP, and a 13 s clip nearly twice as long as a 10 s one. H3 is native at about 1 MP, so there is no more detail past it.",
    group: "Output",
    targets: [{ node: "115", input: "megapixels" }],
  },

  ...samplingParams(ids),
];

export const minimaxH3: WorkflowDef = {
  id: "minimax-h3",
  name: "Text to Video",
  description: "Video from a text prompt.",
  estimatedSeconds: 180,
  hasAudio: true,
  graph,
  // A control that only ever wrote the director's instructions goes out of
  // the form with it. See hideDirectorOnly.
  params: hideDirectorOnly(params, bypass),
  directorBypass: bypass,
  turbo: h3Turbo(130),
  // The content LoRA first, matching the order they stack in: it is a LoRA on
  // the model, and the other two wrap whatever weights are in play by then.
  // Only the fl2va graphs offer it — see h3ContentLora, and the ref2va bases
  // its LoRAs are not made for.
  patches: [h3ContentLora(), ...h3Patches()],
  stepSampler: h3StepSampler(),
  // Nothing about the graph changes per run: only the Lines box's limit.
  finalize: (_graph, values) => checkScriptLines(values),
};
