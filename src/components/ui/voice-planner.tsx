"use client";

import { AudioLines, Pause, Play, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StatusPayload } from "@/app/api/status/route";
import { api, ApiError, stopRun } from "@/lib/client";
import type { ParamValue } from "@/lib/workflows/types";
import { cleanFaces, parseVoicePlan, VOICE_SPEAKERS_ID, type VoicePlan, type VoiceSegment } from "@/lib/workflows/voice";
import { inputVideoUrl } from "./box-picker";
import { Button, Spinner } from "./button";

/**
 * Who talks when, and who gets the new voice.
 *
 * "Find the voices" runs the voice pack's Find Speakers on the clip (the
 * `voice-speakers` tool): the voice separated from everything else, cut into
 * the stretches where someone talks, and grouped by who it sounds like and,
 * on a clip, by whose lips are seen moving with it; a speaker seen talking
 * comes back with a picture of their face. The
 * stretches come back on a timeline, coloured by speaker. Ticking a speaker
 * gives all of their stretches the new voice; a stretch can be ticked or
 * unticked on its own, moved to another speaker, or added by hand where the
 * finder missed one. Everything left unticked keeps its own voice, so a second
 * speaker is a second run on the result.
 *
 * Its value is the whole plan (voice.ts), not just the chosen stretches, so it
 * comes back as it was left; the workflow turns it into spans and refuses a
 * plan made on another clip.
 */

const POLL_MS = 1500;
const UNKNOWN_GRACE = 20;
const COLORS = ["#e3a44b", "#5fa8e8", "#d873b0", "#6cc17a", "#a08cf2", "#e2795a", "#4fc3c3", "#c9c25a"];
const MANUAL = "+";

const colorOf = (speaker: string, order: string[]) =>
  speaker === MANUAL ? "var(--color-fg-muted)" : COLORS[Math.max(0, order.indexOf(speaker)) % COLORS.length];
const fmt = (t: number) => {
  const tenths = Math.round(t * 10);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
};

/** A time as typed: "1:23.4", "1:23", or plain seconds ("83.4"). */
function parseClock(text: string): number | null {
  const match = /^\s*(?:(\d+):)?(\d+(?:\.\d*)?|\.\d+)\s*$/.exec(text);
  if (!match) return null;
  const seconds = Number(match[2]);
  if (match[1] !== undefined && seconds >= 60) return null;
  return Number(match[1] ?? 0) * 60 + seconds;
}

/**
 * One end of a stretch, editable as m:ss.s: typed and kept on Enter or on
 * leaving the field, or nudged a tenth of a second with the arrow keys (a
 * whole second with Shift). A time it cannot read, or one `accept` refuses,
 * puts back what was there.
 */
function TimeField({
  value,
  label,
  disabled,
  accept,
}: {
  value: number;
  label: string;
  disabled?: boolean;
  accept: (next: number) => boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const next = parseClock(draft);
    if (next !== null && Math.abs(next - value) > 0.001) accept(Math.round(next * 100) / 100);
    setDraft(null);
  };
  return (
    <input
      value={draft ?? fmt(value)}
      disabled={disabled}
      inputMode="decimal"
      aria-label={label}
      title="Type m:ss.s, or nudge with the arrow keys (Shift for a whole second)"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") {
          setDraft(null);
        } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          const step = (event.shiftKey ? 1 : 0.1) * (event.key === "ArrowUp" ? 1 : -1);
          const base = draft === null ? value : (parseClock(draft) ?? value);
          if (accept(Math.round((base + step) * 100) / 100)) setDraft(null);
        }
      }}
      className="h-6 w-[4.5rem] rounded-sm border border-border-default bg-raised px-1.5 tabular-nums text-fg"
    />
  );
}

interface Found {
  duration: number;
  segments: Array<{ start: number; end: number; speaker: string }>;
  speakers: Array<{ id: string; seconds: number; face?: string }>;
}

export function VoicePlanner({
  on,
  values,
  value,
  onChange,
  disabled,
}: {
  /** The source params, in the order the workflow reads them. */
  on: string[];
  values: Record<string, ParamValue | undefined>;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const sourceParam = on.find((id) => String(values[id] ?? ""));
  const source = sourceParam ? String(values[sourceParam]) : "";
  const plan = parseVoicePlan(value);
  const stale = plan !== null && plan.source !== source;

  const [promptId, setPromptId] = useState<string | null>(null);
  const [stage, setStage] = useState<"idle" | "starting" | "waiting" | "running">("idle");
  const [error, setError] = useState<string | null>(null);
  const [expected, setExpected] = useState(0);
  const [addStart, setAddStart] = useState("");
  const [addEnd, setAddEnd] = useState("");

  const write = useCallback((next: VoicePlan | null) => onChange(next ? JSON.stringify(next) : ""), [onChange]);

  // The scan: queued ahead of anything pending, polled like the mask check.
  const sourceRef = useRef(source);
  sourceRef.current = source;
  /** While a cancel is being answered nothing is taken: it may still win. */
  const cancelling = useRef(false);
  useEffect(() => {
    if (!promptId) return;
    let stopped = false;
    let unknown = 0;
    const scanned = sourceRef.current;
    const finish = (message: string | null) => {
      if (stopped) return;
      setPromptId(null);
      setStage("idle");
      setError(message);
    };
    const poll = async () => {
      if (stopped) return;
      try {
        const status = await api<StatusPayload>(`/api/status?${new URLSearchParams({ promptId })}`);
        if (stopped) return;
        if (cancelling.current) return void setTimeout(poll, POLL_MS);
        if (status.state === "done") {
          const text = status.briefs?.Speakers;
          if (!text) return finish("The search finished without saying who talks.");
          const found = JSON.parse(text) as Found;
          if (found.segments.length === 0) {
            write(null);
            return finish("No speech was found in it.");
          }
          // The one who talks most is ticked to start with: usually who the clip is about.
          const first = found.speakers[0]?.id;
          const faces = cleanFaces(Object.fromEntries(found.speakers.filter((s) => s.face).map((s) => [s.id, s.face])));
          write({
            source: scanned,
            duration: found.duration,
            segments: found.segments.map((s) => ({ ...s, on: s.speaker === first })),
            ...(faces ? { faces } : {}),
          });
          return finish(null);
        }
        if (status.state === "error") return finish(status.error ?? "The search failed.");
        if (status.state === "unknown" && ++unknown > UNKNOWN_GRACE) return finish("ComfyUI lost track of the search. Try again.");
        setStage(status.state === "queued" ? "waiting" : "running");
        setTimeout(poll, POLL_MS);
      } catch (cause) {
        finish(cause instanceof ApiError || cause instanceof Error ? cause.message : "Lost touch with the server.");
      }
    };
    void poll();
    return () => {
      stopped = true;
    };
  }, [promptId, write]);

  const find = async () => {
    if (!sourceParam) return;
    setError(null);
    setStage("starting");
    try {
      const queued = await api<{ promptId: string }>("/api/generate", {
        method: "POST",
        body: JSON.stringify({ workflowId: VOICE_SPEAKERS_ID, params: { [sourceParam]: source, expected_speakers: expected } }),
      });
      setStage("running");
      setPromptId(queued.promptId);
    } catch (cause) {
      setStage("idle");
      setError(cause instanceof ApiError || cause instanceof Error ? cause.message : "Could not start the search.");
    }
  };

  const cancel = async () => {
    if (!promptId || cancelling.current) return;
    cancelling.current = true;
    const answer = await stopRun(promptId);
    cancelling.current = false;
    // One that had just finished is taken by the poll.
    if (answer === "nothing") return;
    if (answer !== "stopped") return setError(answer.error);
    setPromptId(null);
    setStage("idle");
    setError(null);
  };

  // Listening to a stretch: the source itself, played from its start to its end.
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const stopAt = useRef<number | null>(null);
  const play = (index: number, segment: VoiceSegment) => {
    const el = audio.current;
    if (!el) return;
    if (playing === index) {
      el.pause();
      setPlaying(null);
      return;
    }
    stopAt.current = segment.end;
    el.currentTime = segment.start;
    setPlaying(index);
    void el.play().catch(() => setPlaying(null));
  };
  const onTime = () => {
    const el = audio.current;
    if (!el) return;
    setNow(el.currentTime);
    if (stopAt.current !== null && el.currentTime >= stopAt.current) {
      el.pause();
      setPlaying(null);
      stopAt.current = null;
    }
  };

  const order = useMemo(() => {
    if (!plan) return [] as string[];
    const talk = new Map<string, number>();
    for (const s of plan.segments) if (s.speaker !== MANUAL) talk.set(s.speaker, (talk.get(s.speaker) ?? 0) + s.end - s.start);
    return [...talk.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  }, [plan]);

  if (!source) {
    return <p className="text-[12px] text-fg-subtle">Add a clip first, then find who talks in it.</p>;
  }

  const busy = stage !== "idle";
  const update = (segments: VoiceSegment[]) => plan && write({ ...plan, segments });
  const chosen = plan?.segments.filter((s) => s.on) ?? [];
  const chosenSeconds = chosen.reduce((sum, s) => sum + s.end - s.start, 0);

  const addStretch = () => {
    if (!plan) return;
    const start = parseClock(addStart);
    const end = parseClock(addEnd);
    if (start === null || end === null || !(end > start) || end > plan.duration + 0.05) {
      setError(`A stretch runs from a start to a later end, within 0:00–${fmt(plan.duration)}.`);
      return;
    }
    setError(null);
    update([...plan.segments, { start, end, speaker: MANUAL, on: true }].sort((a, b) => a.start - b.start));
    setAddStart("");
    setAddEnd("");
  };

  // Trimming a stretch: one end moved, kept only while the stretch still runs forward within the clip.
  const retime = (index: number, edge: "start" | "end", time: number) => {
    if (!plan) return false;
    const s = plan.segments[index];
    const start = edge === "start" ? time : s.start;
    const end = edge === "end" ? time : s.end;
    if (start < 0 || end > plan.duration + 0.05 || end - start < 0.1) {
      setError(`A stretch runs from a start to a later end, within 0:00–${fmt(plan.duration)}.`);
      return false;
    }
    setError(null);
    update(plan.segments.map((t, j) => (j === index ? { ...t, start, end: Math.min(end, plan.duration) } : t)));
    return true;
  };

  return (
    <div className="flex flex-col gap-3">
      <audio ref={audio} src={inputVideoUrl(source)} preload="metadata" onTimeUpdate={onTime} onPause={() => setPlaying(null)} />

      <div className="flex flex-wrap items-center gap-2">
        {busy ? (
          <>
            <span className="flex items-center gap-2 text-[12px] text-fg-muted" role="status">
              <Spinner className="size-3.5" />
              {stage === "waiting" ? "Waiting for the run in progress to finish…" : "Finding who talks when…"}
            </span>
            <Button variant="quiet" size="xs" onClick={() => void cancel()}>
              Cancel
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void find()}
              disabled={disabled}
              title="Separates the voice, then groups its stretches by who they sound like and, in a clip, by whose lips move with them. About 20 seconds, plus about 30 seconds a minute of video."
            >
              <AudioLines className="size-3.5 stroke-2" aria-hidden />
              {plan && !stale ? "Find them again" : "Find the voices"}
            </Button>
            <label className="flex items-center gap-1.5 text-[12px] text-fg-muted">
              People talking
              <select
                value={expected}
                onChange={(event) => setExpected(Number(event.target.value))}
                disabled={disabled}
                className="h-7 rounded-md border border-border-default bg-raised px-1.5 text-[12px] text-fg"
              >
                <option value={0}>Work it out</option>
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </div>

      {error ? (
        <p className="text-[12px] text-danger" role="alert">
          {error}
        </p>
      ) : null}

      {stale ? (
        <p className="text-[12px] text-warning">These voices were found on a different clip. Find them again on this one.</p>
      ) : null}

      {plan && !stale ? (
        <>
          {/* Speakers: tick one to give all of their stretches the new voice. */}
          <div className="flex flex-wrap gap-2">
            {[...order, ...(plan.segments.some((s) => s.speaker === MANUAL) ? [MANUAL] : [])].map((speaker) => {
              const theirs = plan.segments.filter((s) => s.speaker === speaker);
              const onCount = theirs.filter((s) => s.on).length;
              const all = onCount === theirs.length;
              const seconds = theirs.reduce((sum, s) => sum + s.end - s.start, 0);
              const firstIndex = plan.segments.findIndex((s) => s.speaker === speaker);
              return (
                <div
                  key={speaker}
                  className={`flex items-center gap-2 rounded-md border px-2 py-1 text-[12px] ${onCount ? "border-border-strong bg-raised" : "border-border-default"}`}
                >
                  <input
                    type="checkbox"
                    checked={all}
                    ref={(el) => {
                      if (el) el.indeterminate = onCount > 0 && !all;
                    }}
                    onChange={() => update(plan.segments.map((s) => (s.speaker === speaker ? { ...s, on: !all } : s)))}
                    disabled={disabled}
                    aria-label={`Give speaker ${speaker} the new voice`}
                    className="size-3.5 accent-[var(--color-accent)]"
                  />
                  {plan.faces?.[speaker] ? (
                    // eslint-disable-next-line @next/next/no-img-element -- a small inline JPEG from the plan, not a served image
                    <img
                      src={plan.faces[speaker]}
                      alt=""
                      className="size-10 rounded-sm object-cover"
                      style={{ boxShadow: `0 0 0 2px ${colorOf(speaker, order)}` }}
                      title={`Seen saying speaker ${speaker}'s lines`}
                    />
                  ) : (
                    <span className="size-2.5 rounded-full" style={{ background: colorOf(speaker, order) }} aria-hidden />
                  )}
                  <span className="font-medium text-fg">{speaker === MANUAL ? "Added by hand" : `Speaker ${speaker}`}</span>
                  <span className="text-fg-subtle tabular-nums">{seconds.toFixed(1)} s</span>
                  <Button
                    variant="quiet"
                    size="icon-sm"
                    onClick={() => play(firstIndex, plan.segments[firstIndex])}
                    title={`Hear speaker ${speaker}'s first stretch`}
                    aria-label={`Hear speaker ${speaker}`}
                  >
                    {playing === firstIndex ? <Pause className="size-3" aria-hidden /> : <Play className="size-3" aria-hidden />}
                  </Button>
                </div>
              );
            })}
          </div>

          {/* The timeline: every stretch where it falls, lit if it changes. */}
          <div
            className="relative h-8 w-full overflow-hidden rounded-md border border-border-default bg-bg-subtle"
            role="group"
            aria-label="Who talks when. Click a stretch to change it or leave it."
          >
            {plan.segments.map((s, i) => (
              <button
                key={`${s.start}-${i}`}
                type="button"
                disabled={disabled}
                onClick={() => update(plan.segments.map((t, j) => (j === i ? { ...t, on: !t.on } : t)))}
                title={`${s.speaker === MANUAL ? "Added" : `Speaker ${s.speaker}`}, ${fmt(s.start)}–${fmt(s.end)} — ${s.on ? "gets the new voice" : "keeps its voice"}`}
                className="absolute inset-y-1 rounded-sm transition-opacity"
                style={{
                  left: `${(s.start / plan.duration) * 100}%`,
                  width: `${Math.max(0.6, ((s.end - s.start) / plan.duration) * 100)}%`,
                  background: colorOf(s.speaker, order),
                  opacity: s.on ? 1 : 0.28,
                  outline: s.on ? "1px solid var(--color-fg)" : "none",
                }}
              />
            ))}
            {playing !== null ? (
              <span
                className="pointer-events-none absolute inset-y-0 w-px bg-fg"
                style={{ left: `${(now / plan.duration) * 100}%` }}
                aria-hidden
              />
            ) : null}
          </div>
          <p className="text-[12px] text-fg-muted">
            {chosen.length === 0
              ? "Nothing is ticked yet: tick a speaker, or click a stretch on the line."
              : `${chosen.length} stretch${chosen.length === 1 ? "" : "es"}, ${chosenSeconds.toFixed(1)} s of ${fmt(plan.duration)}, get the new voice. The rest keep their own.`}
          </p>

          <details className="text-[12px]">
            <summary className="cursor-pointer text-fg-muted">Every stretch, to trim or fix one by hand</summary>
            <ul className="mt-2 flex flex-col gap-1">
              {plan.segments.map((s, i) => (
                // Keyed by place, not time, so a field being trimmed is not remade under the cursor.
                <li key={i} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={s.on}
                    disabled={disabled}
                    onChange={() => update(plan.segments.map((t, j) => (j === i ? { ...t, on: !t.on } : t)))}
                    aria-label={`Change ${fmt(s.start)}–${fmt(s.end)}`}
                    className="size-3.5 accent-[var(--color-accent)]"
                  />
                  <span className="size-2.5 shrink-0 rounded-full" style={{ background: colorOf(s.speaker, order) }} aria-hidden />
                  <span className="flex items-center gap-1 text-fg-subtle">
                    <TimeField
                      value={s.start}
                      label={`Start of the stretch at ${fmt(s.start)}`}
                      disabled={disabled}
                      accept={(time) => retime(i, "start", time)}
                    />
                    –
                    <TimeField
                      value={s.end}
                      label={`End of the stretch at ${fmt(s.start)}`}
                      disabled={disabled}
                      accept={(time) => retime(i, "end", time)}
                    />
                  </span>
                  <select
                    value={s.speaker}
                    disabled={disabled}
                    onChange={(event) => update(plan.segments.map((t, j) => (j === i ? { ...t, speaker: event.target.value } : t)))}
                    className="h-6 rounded-sm border border-border-default bg-raised px-1 text-[12px] text-fg"
                    aria-label="Who this is"
                  >
                    {[...order, MANUAL].map((id) => (
                      <option key={id} value={id}>
                        {id === MANUAL ? "Other" : `Speaker ${id}`}
                      </option>
                    ))}
                  </select>
                  <Button variant="quiet" size="icon-sm" onClick={() => play(i, s)} aria-label="Hear this stretch">
                    {playing === i ? <Pause className="size-3" aria-hidden /> : <Play className="size-3" aria-hidden />}
                  </Button>
                  {s.speaker === MANUAL ? (
                    <Button
                      variant="quiet-danger"
                      size="icon-sm"
                      onClick={() => update(plan.segments.filter((_, j) => j !== i))}
                      aria-label="Remove this stretch"
                    >
                      <Trash2 className="size-3" aria-hidden />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-fg-muted">Add a stretch it missed:</span>
              <input
                value={addStart}
                onChange={(event) => setAddStart(event.target.value)}
                inputMode="decimal"
                placeholder="from 0:00.0"
                className="h-6 w-24 rounded-sm border border-border-default bg-raised px-1.5 text-fg"
                aria-label="From, as m:ss.s"
              />
              <input
                value={addEnd}
                onChange={(event) => setAddEnd(event.target.value)}
                inputMode="decimal"
                placeholder="to 0:00.0"
                className="h-6 w-24 rounded-sm border border-border-default bg-raised px-1.5 text-fg"
                aria-label="To, as m:ss.s"
              />
              <Button variant="quiet" size="xs" onClick={addStretch} disabled={disabled || !addStart || !addEnd}>
                <Plus className="size-3" aria-hidden />
                Add
              </Button>
            </div>
          </details>
        </>
      ) : null}
    </div>
  );
}
