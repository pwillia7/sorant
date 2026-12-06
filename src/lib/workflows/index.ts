import { imageEdit } from "./image-edit";
import { minimaxH3 } from "./minimax-h3";
import { minimaxH3Extend } from "./minimax-h3-extend";
import { minimaxH3Image } from "./minimax-h3-image";
import { minimaxH3ImageSwap } from "./minimax-h3-image-swap";
import { minimaxH3ImageToVideo } from "./minimax-h3-i2v";
import { minimaxH3Reference } from "./minimax-h3-ref";
import { minimaxH3ReferenceVideo } from "./minimax-h3-ref2v";
import { minimaxH3Swap } from "./minimax-h3-swap";
import { swapMaskCheck } from "./swap-mask-check";
import { minimaxMusic3 } from "./minimax-music3";
import { multiScene } from "./multi-scene";
import { musicVideo } from "./music-video";
import { multiSceneStitch, musicVideoStitch } from "./music-video-stitch";
import { upscale } from "./upscale";
import { voiceJoin } from "./voice-join";
import { voiceSpeakers, voiceSwap } from "./voice-swap";
import type { WorkflowDef, WorkflowSummary } from "./types";

/**
 * The predetermined set of workflows the app offers. Add a new file next to
 * minimax-h3.ts and register it here — nothing else needs to change.
 *
 * A turbo variant is not a workflow. Every graph here declares `turbo` and the
 * LoRA is spliced in on the way to the queue, so the list stays one entry per
 * thing the app can do rather than two per thing times a sampling mode.
 */
export const WORKFLOWS: WorkflowDef[] = [
  minimaxH3,
  // MiniMax H3 Image, the still model — not the video graph. See the file.
  minimaxH3Image,
  minimaxH3ImageToVideo,
  minimaxH3Reference,
  minimaxH3ReferenceVideo,
  // Remix's graph with a picture beside the clip and a LoRA under the model.
  minimaxH3Swap,
  // The still model's edit mode with a swap LoRA: a picture, not a clip.
  minimaxH3ImageSwap,
  minimaxH3Extend,
  // Plan a whole video and run Reference to Video once per scene. After the
  // graphs they run, which they name by id.
  musicVideo,
  multiScene,
  // Not a generator: it only takes a finished clip, by the Upscale button.
  upscale,
  // Last, and the only one that is not H3 and not video: a different model
  // family that happens to fit the same shape of definition.
  minimaxMusic3,
  // Not a generator either: the speech in a clip or sound file, given another voice.
  voiceSwap,
  // Not in the picker: the Edit button on a picture runs it. See `tool`.
  imageEdit,
  // Not in the picker: the Character swap's "Check who SAM picks" runs it.
  swapMaskCheck,
  // Not in the picker: the voice planner runs it to find who talks when.
  voiceSpeakers,
  // Not in the picker: joins a long H3 Voice swap's windows.
  voiceJoin,
  // Not in the picker either: the planned videos' panel runs them to join scenes.
  musicVideoStitch,
  multiSceneStitch,
];

export function getWorkflow(id: string): WorkflowDef | undefined {
  return WORKFLOWS.find((workflow) => workflow.id === id);
}

export type { WorkflowDef, WorkflowSummary };
