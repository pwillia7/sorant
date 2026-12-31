"use client";

import { LoaderCircle, RotateCcw } from "lucide-react";
import { voicePartFiles, windowFrames, type ClipChainController } from "@/hooks/use-clip-chain";
import { withToken } from "@/lib/client";
import { totalRenderMs, type Job } from "@/lib/jobs";
import { CHAIN_FPS } from "@/lib/workflows/chain";
import { clock, JoinedVideo, SegmentBadge, videoUrl } from "./long-swap-panel";
import { ClipPlayer, type ClipItem } from "./ui/clip-player";
import { JobRunTime } from "./ui/run-time";
import { Panel, PanelHeader } from "./ui/panel";
import { Button } from "./ui/button";

/**
 * A long Remix, or a long H3 Voice swap, in progress: its parts, how many are
 * done, and the joined video once there is one. See use-clip-chain.ts.
 */

/**
 * What a voice part's player plays, and what it says it is: the preview of
 * what the join will make of the part, or — for a part made before there were
 * previews — H3's raw take, which redraws every sound in its window, labelled
 * as such so it is not mistaken for the result.
 */
function partSound(job: Job | undefined): { url: string; raw: boolean } | undefined {
  const { raw, preview } = voicePartFiles(job);
  if (preview) return { url: preview.url, raw: false };
  return raw ? { url: raw.url, raw: true } : undefined;
}

const icon = { className: "size-3 shrink-0 stroke-2", "aria-hidden": true } as const;

export function ClipChainPanel({ chain }: { chain: ClipChainController }) {
  const { project, states, windowJobs, joinJob } = chain;
  if (!project) return null;

  const total = project.windows.length;
  const voice = project.kind === "voice";
  const noun = voice ? "Voice swap" : "Remix";
  const span = (index: number) => {
    const start = project.windows[index].start;
    return [start / CHAIN_FPS, (start + windowFrames(project, index)) / CHAIN_FPS] as const;
  };
  const clips: ClipItem[] = project.windows.flatMap((_, index) => {
    const url = videoUrl(windowJobs[index]);
    if (!url) return [];
    const [from, to] = span(index);
    return [
      {
        url: withToken(url),
        title: `Part ${index + 1}`,
        subtitle: `${clock(from)}–${clock(to)}`,
        download: `remix-part-${index + 1}.mp4`,
      },
    ];
  });
  const done = states.filter((state) => state === "done").length;
  const failed = states.some((state) => state === "failed" || state === "uncertain");
  const active = states.some((state) => state === "sending" || state === "queued" || state === "running");
  const joined = videoUrl(joinJob);
  const joining = joinJob !== undefined && (joinJob.phase === "queued" || joinJob.phase === "running");
  const joinFailed = joinJob !== undefined && ["error", "cancelled", "unknown"].includes(joinJob.phase);
  const stopped = Boolean(project.paused) || failed;

  const sounds = voice ? windowJobs.map(partSound).filter((sound) => sound !== undefined) : [];
  const voiceNote = !sounds.length
    ? undefined
    : sounds.some((sound) => sound.raw)
      ? "Each part plays as it will be joined: your chosen lines in the new voice, everything else as it was. Parts marked Raw take were made before that and play H3's own take, which redraws every sound in the window; the join still keeps only your chosen lines."
      : "Each part plays as it will be joined: your chosen lines in the new voice, everything else as it was.";
  const continuous = Boolean(project.continuous);
  const hint = voice
    ? joined
      ? "Joined. Redo any part with a new seed and it is joined again on its own."
      : joining
        ? "Every part is done. Joining their sound…"
        : stopped && !active
          ? "Stopped. Resume sends the parts that are not done; the finished ones are kept."
          : "H3 re-voices the clip a window at a time, redrawing all of a window's sound; the join keeps only your chosen lines, in H3's new voice, cleaned up and laid over the clip's own background, and the clip's own sound everywhere else. Parts with no chosen line are not run. Closing this tab does not stop the queue; the join is sent when the page next sees every part done."
    : joined
    ? continuous
      ? "Joined. Redo a part with a new seed and it and every part after it are remixed again, then joined."
      : "Joined. Redo any part with a new seed and it is joined again on its own."
    : joining
      ? "Every part is done. Joining them…"
      : stopped && !active
        ? "Stopped. Resume sends the parts that are not done; the finished ones are kept."
        : continuous
          ? "Continuous: each part carries on from the end of the one before, so they run one after another, then are joined. The next part is sent from this page, so keep it open until they are done."
          : "Every part is queued at once and remixed on its own, then joined. Closing this tab does not stop the queue; the join is sent when the page next sees every part done.";

  return (
    <Panel padded>
      <PanelHeader
        title={`${noun} · ${clock(project.seconds)} in ${total}${continuous ? " continuous" : ""} part${total === 1 ? "" : "s"}`}
        hint={hint}
        action={
          <Button
            variant="quiet"
            size="xs"
            onClick={chain.clear}
            title={`Forget this ${voice ? "voice swap" : "remix"}. Its parts and any join stay in the history.`}
          >
            Start over
          </Button>
        }
      />

      {chain.error ? (
        <p
          className="mb-4 rounded-lg border border-danger/40 bg-danger/5 p-3 text-[13px] leading-relaxed text-danger"
          role="alert"
        >
          {chain.error}
        </p>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div
          className="h-1.5 min-w-32 flex-1 overflow-hidden rounded-full bg-track"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={done}
          aria-label="Parts done"
        >
          <div className="h-full bg-accent transition-[width]" style={{ width: `${(done / total) * 100}%` }} />
        </div>
        <span className="text-[12px] tabular-nums text-fg-muted">
          {done} of {total} done
        </span>
        {stopped && done < total ? (
          <Button size="sm" variant="primary" onClick={() => void chain.resume()} loading={chain.sending}>
            Resume
          </Button>
        ) : null}
        {!stopped && done < total ? (
          <Button size="sm" onClick={() => void chain.stop()}>
            Stop
          </Button>
        ) : null}
        {done === total && (joinFailed || !joinJob) ? (
          <Button size="sm" onClick={() => void chain.join()} loading={chain.sending}>
            {joinFailed ? "Join again" : "Join"}
          </Button>
        ) : null}
      </div>

      {joining ? (
        <p className="mb-4 flex items-center gap-2 text-[13px] text-fg-muted" role="status">
          <LoaderCircle {...icon} className="size-3.5 shrink-0 stroke-2 motion-safe:animate-spin" />
          {joinJob?.phase === "queued"
            ? `Join queued${joinJob.queuePosition ? `, ${joinJob.queuePosition} ahead` : ""}…`
            : "Joining the parts…"}
        </p>
      ) : null}

      {joined ? (
        <JoinedVideo
          url={joined}
          download={voice ? "voice-swap.mp4" : "remix.mp4"}
          took={totalRenderMs([...windowJobs, joinJob])}
        />
      ) : null}

      {voiceNote ? <p className="mb-2 text-[12px] leading-snug text-fg-muted">{voiceNote}</p> : null}

      <ol className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-2">
        {project.windows.map((window, index) => {
          const job = windowJobs[index];
          const url = voice ? undefined : videoUrl(job);
          const sound = voice ? partSound(job) : undefined;
          const [from, to] = span(index);
          return (
            <li
              key={window.start}
              className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border-default bg-bg-subtle p-2"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[12px] font-medium text-fg">Part {index + 1}</span>
                <span className="font-mono text-[11px] tabular-nums text-fg-subtle">
                  {clock(from)}–{clock(to)}
                </span>
              </div>
              {url ? (
                <ClipPlayer
                  item={clips.find((clip) => clip.url === withToken(url)) ?? { url: withToken(url), title: `Part ${index + 1}` }}
                  siblings={clips}
                  className="aspect-video w-full rounded"
                />
              ) : null}
              {sound ? (
                <>
                  <audio
                    controls
                    preload="none"
                    src={withToken(sound.url)}
                    className="h-8 w-full"
                    aria-label={sound.raw ? `Part ${index + 1}, H3's raw take` : `Part ${index + 1}, as it will be joined`}
                  />
                  {sound.raw ? <p className="text-[11px] leading-snug text-warning">Raw take</p> : null}
                </>
              ) : null}
              <div className="flex flex-wrap items-center gap-1">
                <SegmentBadge
                  state={states[index]}
                  job={job}
                  original={false}
                  running={voice ? "re-voicing" : "remixing"}
                />
                {states[index] === "done" ? <JobRunTime job={job} /> : null}
                {states[index] === "done" && !joining && !chain.sending ? (
                  <Button
                    variant="quiet"
                    size="xs"
                    className="ml-auto"
                    onClick={() => chain.redo(index)}
                    aria-label={`Redo part ${index + 1}`}
                    title={
                      voice
                        ? `Re-voice part ${index + 1} again with a new seed. The parts are joined again once it is done.`
                        : continuous && index < total - 1
                        ? `Remix part ${index + 1} again with a new seed, and every part after it, since they carry on from it. The parts are joined again once they are done.`
                        : `Remix part ${index + 1} again with a new seed. The parts are joined again once it is done.`
                    }
                  >
                    <RotateCcw {...icon} /> Redo
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}
