import { chainPartOf } from "../../src/lib/workflows/chain";
import { effectiveSeconds, styleReferences } from "../../src/lib/workflows/minimax-common";
import {
  EXTEND_DIRECTOR, IMAGE_DIRECTOR, REFERENCE_DIRECTOR, REMIX_DIRECTOR, TEXT_DIRECTOR,
} from "../../src/lib/workflows/minimax-directors";
import { parseScript, SCRIPT_PARAM } from "../../src/lib/workflows/script-lines";
import { shotCount, shotMode } from "../../src/lib/workflows/shot-plan";
import { isSilentClip } from "../../src/lib/audio-track";
import type { ParamValue } from "../../src/lib/workflows/types";

export type DirectorId = "text" | "image" | "reference" | "remix" | "extend";

/** The app's own directors: what every variant is compared with, and what every run uses. */
export const BASELINE: Record<DirectorId, string> = {
  text: TEXT_DIRECTOR,
  image: IMAGE_DIRECTOR,
  reference: REFERENCE_DIRECTOR,
  remix: REMIX_DIRECTOR,
  extend: EXTEND_DIRECTOR,
};

export const WORKFLOW_OF: Record<DirectorId, string> = {
  text: "minimax-h3",
  image: "minimax-h3-i2v",
  reference: "minimax-h3-ref",
  remix: "minimax-h3-ref2v",
  extend: "minimax-h3-extend",
};

/** What about a run decides which instructions it needs. Read from the resolved values alone. */
export interface Context {
  director: DirectorId;
  /** 0 when a remix's clip could not be measured. */
  seconds: number;
  /** How many shots the shot plan asks for: null where this run has no plan. */
  shots: number | "own" | null;
  pictures: number;
  /** A picture set to Style only decides the look. */
  styled: boolean;
  naturalLook: boolean;
  /** Any standalone recording, or a reference clip's own soundtrack. */
  audio: boolean;
  lockedTrack: boolean;
  /** The user typed the lines out, and the app puts them in afterwards. */
  script: boolean;
  /** A remix whose clip has no sound. */
  silent: boolean;
  part: boolean;
}

export function contextOf(director: DirectorId, values: Record<string, ParamValue>): Context {
  const text = (id: string) => String(values[id] ?? "").trim();
  const seconds = director === "remix" ? Number(values.source_seconds) || 0 : effectiveSeconds(Number(values.duration));
  const pictures = director === "reference"
    ? Object.keys(values).filter((id) => /^reference_image_\d+$/.test(id) && text(id)).length
    : 0;
  const lockedTrack = director === "reference" && text("reference_audio") !== "" && values.reference_track_lock === true;
  const planned = (director === "text" || director === "reference") && !lockedTrack;
  const mode = shotMode(String(values.prompt ?? ""));
  return {
    director,
    seconds,
    shots: !planned ? null : mode === "one" ? 1 : mode === "own" ? "own" : shotCount(seconds),
    pictures,
    styled: director === "reference" && styleReferences(values).length > 0,
    naturalLook: "look" in values && values.look !== "cinematic",
    audio: director === "reference" && (text("reference_audio") !== "" || text("reference_voice") !== "" ||
      (text("reference_video") !== "" && values.reference_video_audio === true)),
    lockedTrack,
    script: parseScript(text(SCRIPT_PARAM)).length > 0,
    silent: director === "remix" && isSilentClip(text("reference_video")),
    part: director === "remix" && chainPartOf(values.segment) !== null,
  };
}
