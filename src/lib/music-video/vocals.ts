"use client";

import type { StatusPayload } from "@/app/api/status/route";
import { api } from "@/lib/client";
import { VOICE_SPEAKERS_ID } from "@/lib/workflows/voice-swap";

/**
 * Where in a song someone is singing, so the planner stops writing a singer
 * mouthing words over the instrumental parts.
 *
 * The planner cannot hear the song. Left to guess it wrote "sings" into every
 * scene, and H3 follows the prompt over the track: a fully instrumental 17 s
 * intro came back sung through (2026-10-20). Loudness tricks in the browser
 * were little better than guessing. What works is separating the vocal: Voice
 * swap's "Find the voices" tool (the voice pack's BS-RoFormer, then Find
 * Speakers) run on the song. On the separated vocal an instrumental stretch is
 * close to digital silence — −90 to −120 dB against −20 to −45 while anyone
 * sings — and Find Speakers' stretches of "speech" are the sung stretches,
 * matching where Whisper hears words (three Music 3 songs, 2026-12-02). About
 * a minute for a two-minute song.
 *
 * Best effort: without the voice pack, or if the run fails, the plan goes
 * ahead as it always did, on the planner's guess.
 */

const POLL_MS = 2000;
/** A song of several minutes takes a few; past this it is given up on. */
const GIVE_UP_MS = 8 * 60_000;
/** Gaps shorter than this between sung stretches are breaths, not breaks. */
const BREATH_SECONDS = 1.5;

/** Sung stretches, in seconds of the song, or null when they could not be found. */
export async function findVocals(song: string, signal?: { cancelled: boolean }): Promise<Array<[number, number]> | null> {
  let promptId: string;
  try {
    const queued = await api<{ promptId: string }>("/api/generate", {
      method: "POST",
      body: JSON.stringify({ workflowId: VOICE_SPEAKERS_ID, params: { source_audio: song } }),
    });
    promptId = queued.promptId;
  } catch {
    return null;
  }
  const started = Date.now();
  while (Date.now() - started < GIVE_UP_MS) {
    if (signal?.cancelled) return null;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    let status: StatusPayload;
    try {
      status = await api<StatusPayload>(`/api/status?${new URLSearchParams({ promptId })}`);
    } catch {
      continue;
    }
    if (status.state === "error") return null;
    if (status.state !== "done") continue;
    const text = status.briefs?.Speakers;
    if (!text) return null;
    try {
      const found = JSON.parse(text) as { segments: Array<{ start: number; end: number }> };
      return mergeStretches(found.segments.map((s) => [s.start, s.end] as [number, number]));
    } catch {
      return null;
    }
  }
  await api("/api/cancel", { method: "POST", body: JSON.stringify({ promptId }) }).catch(() => undefined);
  return null;
}

/** Every speaker's stretches as one list, in order, with breaths closed up. */
export function mergeStretches(stretches: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...stretches].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start - last[1] < BREATH_SECONDS) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
