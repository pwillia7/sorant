/**
 * What the benchmark renders. Everything after the first case is made from the
 * first case's own clip, so nothing of anyone's is uploaded.
 */
import type { ComfyGraph } from "../../src/lib/comfy";
import { applyParams } from "../../src/lib/params";
import { getWorkflow } from "../../src/lib/workflows";
import { CHAIN_FPS, CHAIN_LEAD, chainValue, type ChainWindow } from "../../src/lib/workflows/chain";

/** What a case may read: the first clip, and the tail of the part before. */
export interface Made {
  clip: string;
  clipSeconds: number;
  tail: string;
}
export interface Step {
  id: string;
  name: string;
  workflow: string;
  /** Seconds the result should run. */
  seconds: (made: Made) => number;
  values: (made: Made) => Record<string, unknown>;
  /** Reads the latent tail of the step before it. */
  handoff?: true;
  h3?: true;
}
export interface Case {
  id: string;
  name: string;
  steps: Step[];
}

/** H3 rounds 5 s up to 124 frames. */
const CLIP_FRAMES = 124;
const PARTS: ChainWindow[] = [{ start: 0, frames: 56 }, { start: 56, frames: CLIP_FRAMES - 56, lead: CHAIN_LEAD }];
const PROMPT =
  "integrated_multimodal_description: [Shot 1] Live-action, naturalistic, a static medium shot of a woman in a green raincoat at a bus stop at dusk. She looks at the camera and says: <d>[English] The last bus left an hour ago.</d>\n\noverall_soundscape: Light rain on a shelter roof.\n\nnon_diegetic_music: N/A";
/** As written: no director runs, so nothing is billed and no language model is loaded. */
const COMMON = { literal_prompt: true, megapixels: 0.5 };

export const CASES: Case[] = [
  {
    id: "baseline", name: "Text to Video, 5 s",
    steps: [{ id: "baseline", name: "Text to Video, 5 s", workflow: "minimax-h3", h3: true, seconds: () => CLIP_FRAMES / CHAIN_FPS, values: () => ({ ...COMMON, prompt: PROMPT, duration: 5 }) }],
  },
  {
    id: "reference", name: "Reference to Video from a clip, 5 s",
    steps: [{
      id: "reference", name: "Reference to Video from a clip, 5 s", workflow: "minimax-h3-ref", h3: true, seconds: () => CLIP_FRAMES / CHAIN_FPS,
      values: ({ clip }) => ({ ...COMMON, prompt: "The camera and movement of <Video 1>, with a man in a yellow coat at a train platform.", duration: 5, reference_video: clip }),
    }],
  },
  {
    id: "handoff", name: "Continuous Remix, two parts",
    steps: PARTS.map((window, index) => ({
      id: `handoff-${index + 1}`, name: `Continuous Remix, part ${index + 1}`, workflow: "minimax-h3-ref2v", h3: true as const, ...(index ? { handoff: true as const } : {}),
      seconds: ({ clipSeconds }) => (index ? clipSeconds - window.start / CHAIN_FPS : window.frames / CHAIN_FPS),
      values: ({ clip, tail }) => ({
        literal_prompt: true, prompt: "Make it snow.", reference_video: clip, segment: chainValue(PARTS, index),
        part_tail: index ? tail : "", source_seconds: (window.frames + (window.lead ?? 0)) / CHAIN_FPS,
      }),
    })),
  },
  {
    // Not Upscale: RTX Video Super Resolution has hung ComfyUI as it finished,
    // and a benchmark that may not restart ComfyUI must not risk needing to.
    id: "voice", name: "Voice swap (Seed-VC v1)",
    steps: [{
      id: "voice", name: "Voice swap (Seed-VC v1)", workflow: "voice-swap", seconds: ({ clipSeconds }) => clipSeconds,
      values: ({ clip, clipSeconds }) => ({ source_video: clip, clip_seconds: clipSeconds, voice_reference: clip, voice_engine: "seedvc1" }),
    }],
  },
];

export const SEED = 1001;

/** The graph for one step. Repeats move the seed on, or ComfyUI would answer from its cache. */
export function graphFor(step: Step, repeat: number, made: Made): ComfyGraph {
  const workflow = getWorkflow(step.workflow)!;
  const seed = SEED + repeat;
  const values = { ...step.values(made), ...(workflow.params.some((param) => param.id === "seed") ? { seed } : {}), ...(workflow.params.some((param) => param.id === "voice_seed") ? { voice_seed: seed } : {}) };
  const { graph } = applyParams(workflow, values, undefined, step.h3 ? { turbo: true, patches: ["sage"] } : {});
  const paid = Object.values(graph).find((node) => /VercelAIGateway/.test(node.class_type));
  if (paid) throw new Error(`${step.name} would call the paid gateway (${paid.class_type}).`);
  return graph;
}
