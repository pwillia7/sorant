"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { StatusPayload } from "@/app/api/status/route";
import { appStore, type AppStore } from "@/lib/app-store";
import { api, ApiError } from "@/lib/client";
import {
  applyRecheck,
  cancelledJob,
  learnedEstimateSeconds,
  isActive,
  notificationFor,
  isFavorite,
  lostTrackOf,
  type CancelRequest,
  type Job,
  type JobOutput,
  type MusicVideoTag,
} from "@/lib/jobs";
import { notify } from "@/lib/notifications";
import { askStatuses } from "@/lib/status-query";
import { workflowLabel, type RunModes } from "@/lib/workflows/modes";
import { REWRITE_MODEL } from "@/lib/workflows/rewrite-model";
import type { ParamValue, WorkflowSummary } from "@/lib/workflows/types";
import { newId } from "@/lib/new-id";

const POLL_INTERVAL_MS = 1500;
/**
 * ComfyUI reports nothing for a moment between accepting a prompt and queueing
 * it. Only treat "unknown" as lost once a job has had well past that to appear.
 */
const SETTLE_GRACE_MS = 60_000;

/**
 * When to stop asking about a job and call the connection, rather than the run,
 * the thing that is broken.
 *
 * Both conditions have to hold, because either one alone gets a case wrong. A
 * count alone trips too early when the failures are instant — a refused
 * connection answers in milliseconds, so three of those are over in a few
 * seconds and a passing blip would kill a render that was going to be fine. A
 * duration alone trips on a single slow answer: an unreachable host is more
 * often blackholed than refused, and one poll then sits for the route's whole
 * 20-second ComfyUI timeout, which is not yet evidence of anything.
 *
 * Together they say: several failures in a row, spanning long enough that this
 * is not a hiccup. In practice that lands around a minute either way — well
 * past any blip, and well short of the day `expireStale` would otherwise take
 * to notice, which is the behaviour this replaces.
 */
const MAX_POLL_FAILURES = 3;
const GIVE_UP_AFTER_MS = 45_000;

/** How many lost runs a recheck of all of them asks about. */
const RECHECK_LIMIT = 100;

/** Longer than the cancel route is allowed to run. */
const CANCEL_TIMEOUT_MS = 35_000;
/**
 * How long a cancel ComfyUI took may go without the run ending before it is
 * offered again. ComfyUI only stops between steps, and one can take a minute.
 */
const CANCEL_SETTLE_MS = 90_000;
/** The same where no status says how the run is doing. Longer, so that one that does goes first. */
const END_TIMEOUT_MS = CANCEL_SETTLE_MS + 5000;

/** How long a request to queue a run may still be on its way: longer than /api/generate is allowed to run. */
const SEND_LEASE_MS = 90_000;
/** And after it came back with an error that does not say. */
const SEND_SETTLE_MS = 15_000;
/** How often to ask about runs whose sending got no answer. */
const SEND_CHECK_MS = 3_000;

/** Backoff for the nth consecutive failure, capped to stay responsive. */
function retryDelayMs(failures: number): number {
  return Math.min(POLL_INTERVAL_MS * 2 ** failures, 10_000);
}

interface GenerateResponse {
  promptId: string;
  queueNumber: number;
  resolved: Record<string, ParamValue>;
  /** The switches the run actually got, which can be fewer than were asked for. */
  patches?: string[];
  /** Which LoRA each content switch applied, and at what. */
  loras?: Job["loras"];
  /** Whether the brief was written on the ComfyUI machine. */
  localDirector?: boolean;
  /** On which local model, by id. */
  localModel?: string;
  /** The file name a batched run writes under. See `Job.runKey`. */
  runKey?: string;
  /** The estimate bucket the server chose, such as "x6" for six slices. See `slicedBy`. */
  variant?: string;
  estimatedSeconds: number | null;
}

type SubmitOptions = RunModes & {
  /** Apply the turbo LoRA the memory-sparing way. Nothing without turbo. */
  lowVram?: boolean;
  /** Write the brief on the ComfyUI machine with this local model id. */
  localDirector?: string;
  /**
   * Write the brief with this gateway model, on a workflow that has one —
   * chosen for the app rather than on the form. See `REWRITE_MODEL`.
   */
  rewriteModel?: string;
  /** The generation whose clip this one was made from, if any. */
  derivedFrom?: string;
  /** The music video this run is part of. See `Job.musicVideo`. */
  musicVideo?: MusicVideoTag;
};

/**
 * What came of sending a run.
 * - `accepted`: it is in ComfyUI's queue, under this id.
 * - `refused`: it is not, for certain.
 * - `uncertain`: nobody can say yet. ComfyUI is asked until it answers, and
 *   the run joins the library if it did arrive. Not to be sent again meanwhile.
 */
export type SendResult = { kind: "accepted"; promptId: string } | { kind: "refused" } | { kind: "uncertain" };

/**
 * What came of asking for a run to be stopped. None of these but `ended` says
 * it has: only `endRun` may be taken as leave to send something in its place.
 * - `accepted`: ComfyUI took it. The run goes on until ComfyUI next looks.
 * - `refused`: ComfyUI had nothing to cancel, and does not say it has ended.
 * - `failed`: it could not be asked, or could not do it.
 * - `pending`: the run is not known to have arrived. It is stopped if it does.
 * - `ended`: it was over already, whichever way. A result is kept.
 */
export type CancelOutcome = "accepted" | "refused" | "failed" | "pending" | "ended";

/** Whether a Stop left the run going with nothing more to come of it. */
export const cancelMissed = (outcome: CancelOutcome) => outcome === "refused" || outcome === "failed";

export interface JobsController {
  /** The library, newest first. */
  jobs: Job[];
  /**
   * Every job on record: the library, the runs taken out of it that a project
   * still needs, and those on their way to ComfyUI. What a project is built
   * from; never what tells it that something was not sent.
   */
  tracked: Job[];
  store: AppStore;
  /** Why nothing is being saved, when nothing is. */
  storageProblem: string | null;
  activeCount: number;
  /** Median render time for a job's workflow and mode, from this device's own history. */
  estimateFor: (job: Job) => number | null;
  submitting: boolean;
  submitError: string | null;
  submitErrorField: string | null;
  submit: (
    workflow: WorkflowSummary,
    values: Record<string, ParamValue>,
    /** Each mode is only offered where the workflow declares it. */
    options?: SubmitOptions,
  ) => Promise<string | null>;
  /** The same, under an id already on record, and saying which way it failed. */
  send: (
    workflow: WorkflowSummary,
    values: Record<string, ParamValue>,
    options: SubmitOptions,
    promptId: string,
  ) => Promise<SendResult>;
  /**
   * Tag runs as parts of a music video after the fact, by prompt id. Only runs
   * with no tag yet are touched: it is for runs submitted before the tag
   * existed, which the project still knows by id.
   */
  tagMusicVideo: (tags: Record<string, MusicVideoTag>) => void;
  /**
   * Finish runs this device lost track of with the files found for them on the
   * box, by prompt id — or correct a run an earlier search finished. See
   * `lostTrackOf` and `recoverScenes`.
   */
  recover: (found: Record<string, { outputs: JobOutput[]; completedAt: number }>) => void;
  /**
   * Ask ComfyUI again about runs this device lost track of — every one, or
   * these. Resolves to what it said by prompt id, with no key for a run it gave
   * no answer about, or null when it answered about none. See `applyRecheck`.
   */
  recheckLost: (promptIds?: string[]) => Promise<Record<string, StatusPayload> | null>;
  /**
   * Ask ComfyUI to stop a run. It stays in flight until its status says it has
   * ended: see `Job.cancelRequest`.
   */
  cancel: (promptId: string) => Promise<CancelOutcome>;
  /**
   * The same, waiting until the run is known to have ended. False when it may
   * still be going, and then nothing may be sent in its place.
   */
  endRun: (promptId: string) => Promise<boolean>;
  /**
   * Take a run out of the library. One a project on screen is built on, or
   * that is still going for one, is kept out of sight until the project is
   * put away, so tidying up never costs a project what it has done.
   */
  remove: (promptId: string) => void;
  /** Drop a run for good, project or not: a director's reply once it has been read. */
  forget: (promptId: string) => void;
  /** Drop several at once, so a day's worth is one state write. */
  removeMany: (promptIds: string[]) => void;
  /** Mark or unmark a generation as one to keep. */
  toggleFavorite: (promptId: string) => void;
  /** Everything finished except the favourites, which is the point of them. */
  clearFinished: () => void;
  dismissSubmitError: () => void;
}

/** Fold a poll result into a job, returning the same object when nothing moved. */
function applyStatus(job: Job, status: StatusPayload | undefined): Job {
  if (!status) return job;
  // An answer that arrives after the run has ended changes nothing, except
  // that a result beats a cancel.
  if (!isActive(job) && !(job.phase === "cancelled" && status.state === "done")) return job;

  const wantsCancel = job.cancelRequest;
  if (wantsCancel && status.interrupted) {
    return { ...cancelledJob(job), briefs: status.briefs };
  }

  if (status.state === "done") {
    return {
      ...job,
      phase: "done",
      cancelRequest: undefined,
      queuePosition: null,
      outputs: status.outputs,
      briefs: status.briefs,
      completedAt: Date.now(),
    };
  }

  if (status.state === "error") {
    return {
      ...job,
      // Failed on its own while someone was stopping it: nothing is to try it again.
      phase: wantsCancel ? "cancelled" : "error",
      cancelRequest: undefined,
      queuePosition: null,
      error: status.error ?? "The workflow failed while executing.",
      briefs: status.briefs,
      completedAt: Date.now(),
    };
  }

  if (status.state === "unknown") {
    // Either still settling, or gone for good — ComfyUI restarted and dropped
    // its history, or it was cancelled outside this app. A cancel from here
    // that ComfyUI took explains it at once: a run that never started leaves
    // no history. One still waiting for its answer waits for that first.
    if (wantsCancel?.state === "accepted") return cancelledJob(job);
    if (wantsCancel?.state === "pending" && Date.now() - wantsCancel.at <= CANCEL_TIMEOUT_MS + 5000) return job;
    if (Date.now() - job.submittedAt < SETTLE_GRACE_MS) return job;
    if (wantsCancel) return cancelledJob(job);
    return { ...job, phase: "unknown", queuePosition: null };
  }

  const phase = status.state === "running" ? "running" : "queued";
  // Stamp the moment it leaves the queue, so progress and learned estimates
  // measure rendering rather than waiting.
  const startedAt =
    phase === "running" && job.startedAt === undefined
      ? Date.now()
      : job.startedAt;
  const cancelRequest =
    wantsCancel?.state === "pending" && Date.now() - wantsCancel.at > CANCEL_TIMEOUT_MS + 5000
      ? {
          state: "failed" as const,
          at: Date.now(),
          error: "The page closed before the cancel was answered. Cancel again if it is still going.",
        }
      : wantsCancel?.state === "accepted" && Date.now() - wantsCancel.at > CANCEL_SETTLE_MS
      ? {
          state: "failed" as const,
          at: Date.now(),
          error: "ComfyUI took the cancel but has not stopped yet. It stops between steps; you can ask again.",
        }
      : wantsCancel;

  if (
    job.phase === phase &&
    job.queuePosition === status.queuePosition &&
    job.startedAt === startedAt &&
    job.cancelRequest === cancelRequest
  ) {
    return job;
  }
  return { ...job, phase, queuePosition: status.queuePosition, startedAt, cancelRequest };
}

export function useJobs(store: AppStore = appStore()): JobsController {
  const tracked = useSyncExternalStore(store.subscribe, store.getJobs, store.getJobs);
  const storageProblem = useSyncExternalStore(store.subscribe, store.getProblem, store.getProblem);
  const setJobs = useCallback((change: (jobs: Job[]) => Job[]) => store.updateJobs(change), [store]);
  const jobs = useMemo(() => tracked.filter((job) => !job.removed && !job.sending), [tracked]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitErrorField, setSubmitErrorField] = useState<string | null>(null);

  // Announce each ending once, whichever tab hears of it first and however
  // often the page is loaded. The store keeps the list; the ref only saves
  // asking it again on every render.
  const notifiedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const job of tracked) {
      if (job.phase !== "done" && job.phase !== "error") continue;
      const key = `${job.promptId}:${job.phase}`;
      if (notifiedRef.current.has(key)) continue;
      notifiedRef.current.add(key);

      // Skip anything already finished when the page loaded.
      if (!job.completedAt || Date.now() - job.completedAt > 10_000) continue;

      const { title, body, tag } = notificationFor(job);
      void store.claimNotice(key).then((first) => {
        if (first) notify(title, body, tag);
      });
    }
  }, [tracked, store]);

  const activeIds = useMemo(
    () =>
      tracked
        .filter((job) => isActive(job) && !job.sending)
        .map((job) => job.promptId)
        .sort()
        .join(","),
    [tracked],
  );

  /**
   * Stop waiting on the given jobs, and say so.
   *
   * Reached only from the poll loop, once the status checks have failed for long
   * enough that the connection is the broken thing. The alternative is what this
   * replaces: a job that sits at "Rendering" with a progress bar filling against
   * an estimate, indistinguishable from a slow render, until `expireStale`
   * quietly relabels it a day later. A generation nobody is waiting on any more
   * should say so.
   *
   * It used to send a cancel as well, to save the GPU a clip nothing would
   * collect. Something does collect it now — `recheckLost`, once the connection
   * is back — and the usual cause is this end's internet rather than the box,
   * so the run is left to finish.
   */
  const abandonActive = useCallback((promptIds: string[], cause: unknown) => {
    const detail =
      cause instanceof ApiError ? cause.message : "Lost contact with the server.";
    const doomed = new Set(promptIds);

    setJobs((previous) =>
      previous.map((job) =>
        doomed.has(job.promptId) && isActive(job)
          ? {
              ...job,
              phase: "error" as const,
              queuePosition: null,
              completedAt: Date.now(),
              lostContact: true,
              error:
                `${detail} Gave up after ${MAX_POLL_FAILURES} failed status checks. ` +
                "The run carries on on the ComfyUI machine, and this is checked " +
                "again when the connection is back.",
            }
          : job,
      ),
    );
  }, [setJobs]);

  const recheckInFlight = useRef(new Map<string, Promise<StatusPayload | undefined>>());

  /**
   * Ask ComfyUI again about runs this device lost track of. See `applyRecheck`.
   *
   * Every lost run when no ids are given, newest first and at most
   * `RECHECK_LIMIT` of them — anything older has almost certainly outlived
   * ComfyUI's history. Runs asked for by id are all asked about, however many:
   * a caller that is owed an answer must not have one skipped.
   *
   * A run already being asked about is not asked about twice: overlapping
   * callers share its answer, each getting the ids it named.
   *
   * An id with no key in the result was not answered. That is not "unknown",
   * which is ComfyUI saying it has no record, and is no reason to send a run
   * again. Null when nothing at all could be answered.
   */
  const recheckLost = useCallback(
    async (promptIds?: string[]): Promise<Record<string, StatusPayload> | null> => {
      const ids = promptIds
        ? [...new Set(promptIds)]
        : store
            .getJobs()
            .filter(lostTrackOf)
            .sort((a, b) => b.submittedAt - a.submittedAt)
            .slice(0, RECHECK_LIMIT)
            .map((job) => job.promptId);
      if (ids.length === 0) return {};

      const asking = recheckInFlight.current;
      const fresh = ids.filter((id) => !asking.has(id));
      if (fresh.length > 0) {
        const check = askStatuses(fresh).then(({ statuses }) => {
          for (const id of fresh) asking.delete(id);
          setJobs((previous) => {
            const next = previous.map((job) => applyRecheck(job, statuses[job.promptId]));
            return next.some((job, index) => job !== previous[index]) ? next : previous;
          });
          return statuses;
        });
        for (const id of fresh) asking.set(id, check.then((statuses) => statuses[id]));
      }

      const answers = await Promise.all(ids.map(async (id) => [id, await asking.get(id)] as const));
      const answered = answers.filter((answer): answer is readonly [string, StatusPayload] => answer[1] !== undefined);
      return answered.length > 0 ? Object.fromEntries(answered) : null;
    },
    [store, setJobs],
  );

  // One request per tick for every 25 jobs in flight, rather than one per job,
  // so a deep queue does not multiply load on the ComfyUI box.
  useEffect(() => {
    if (!activeIds) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let inFlight = false;

    // The current run of consecutive failures. A closure variable rather than a
    // ref, so it resets whenever the set of active jobs changes: a successful
    // poll is what normally changes that set, and it would have reset anyway.
    let failures = 0;
    let firstFailureAt = 0;

    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { statuses, cause } = await askStatuses(activeIds.split(","));
        // Any answer means the connection is up. Ids without one keep the state
        // they had and are asked about again next tick, never given up on
        // while others are being answered.
        if (cause !== undefined && Object.keys(statuses).length === 0) throw cause;
        failures = 0;
        // The same array back when nothing moved, not a fresh one holding the
        // same objects. `applyStatus` already returns the identical job when a
        // poll says nothing new, so this is a cheap identity check — and it is
        // what stops a tick that changed nothing from re-rendering the history
        // and rewriting the whole of localStorage. Most ticks change nothing:
        // a render sits in `running` for minutes. Without this the cost of
        // keeping history is paid every 1.5 seconds rather than when something
        // actually happens, which is what made its size worth rationing.
        setJobs((previous) => {
          const next = previous.map((job) =>
            applyStatus(job, statuses[job.promptId]),
          );
          return next.some((job, index) => job !== previous[index])
            ? next
            : previous;
        });
        // After the answers are in, not before: they hold for every job still
        // here, whatever joined or left while they were on their way.
        if (cancelled) return;
        timer = setTimeout(poll, POLL_INTERVAL_MS);
      } catch (cause) {
        if (cancelled) return;
        // An auth failure will not fix itself.
        if (cause instanceof ApiError && cause.status === 401) return;

        failures += 1;
        if (failures === 1) firstFailureAt = Date.now();

        if (
          failures >= MAX_POLL_FAILURES &&
          Date.now() - firstFailureAt >= GIVE_UP_AFTER_MS
        ) {
          // Nothing reschedules from here: giving up settles every job in
          // flight, which empties activeIds and tears this loop down.
          abandonActive(activeIds.split(","), cause);
          return;
        }

        timer = setTimeout(poll, retryDelayMs(failures));
      } finally {
        inFlight = false;
      }
    };

    timer = setTimeout(poll, 300);

    // Hidden tabs get their timers throttled to about once a minute, so catch
    // up the moment the tab is looked at again.
    const onVisibilityChange = () => {
      if (cancelled || document.visibilityState !== "visible") return;
      clearTimeout(timer);
      void poll();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [activeIds, abandonActive, setJobs]);

  const cancelsInFlight = useRef(new Map<string, Promise<CancelOutcome>>());
  const cancel = useCallback((promptId: string): Promise<CancelOutcome> => {
    const find = () => store.getJobs().find((job) => job.promptId === promptId);
    const over = () => {
      const job = find();
      return job !== undefined && !isActive(job) && !lostTrackOf(job);
    };
    if (over()) return Promise.resolve("ended");
    // Not known to have arrived: nothing to cancel yet, and stopped if it has.
    if (find()?.sending) {
      setJobs((previous) =>
        previous.map((job) =>
          job.promptId === promptId && job.sending ? { ...job, sending: { ...job.sending, unwanted: true } } : job,
        ),
      );
      // As stored, it may be known to have arrived, by a tab this one had not heard from.
      return store.saved().then(() => {
        const job = find();
        return !job || job.sending ? "pending" : over() ? "ended" : ask();
      });
    }
    return ask();

    function ask(): Promise<CancelOutcome> {
      const underWay = cancelsInFlight.current.get(promptId);
      if (underWay) return underWay;

      // Only ever a note on a run that is still open. Its phase is the poll
      // loop's to settle, from what ComfyUI says, so a result that beats the
      // cancel is kept and a cancel that never arrived is not taken for one.
      const note = (request: Omit<CancelRequest, "at">, opening = false) =>
        setJobs((previous) =>
          previous.map((job) =>
            job.promptId === promptId && (opening ? isActive(job) : job.cancelRequest)
              ? { ...job, cancelRequest: { ...request, at: Date.now() } }
              : job,
          ),
        );

      note({ state: "pending" }, true);
      const asked = (async (): Promise<CancelOutcome> => {
        try {
          const { cancelled } = await api<{ cancelled: boolean }>("/api/cancel", {
            method: "POST",
            body: JSON.stringify({ promptId }),
            signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
          });
          note(
            cancelled
              ? { state: "accepted" }
              : {
                  state: "failed",
                  error: "ComfyUI had nothing to cancel, so this may have just ended. Checking.",
                },
          );
          if (cancelled) return "accepted";
          // Most often it has just ended, so ask rather than report a failure.
          const { statuses } = await askStatuses([promptId]);
          setJobs((previous) => {
            const next = previous.map((job) => (job.promptId === promptId ? applyStatus(job, statuses[promptId]) : job));
            return next.some((job, index) => job !== previous[index]) ? next : previous;
          });
          return over() ? "ended" : "refused";
        } catch (cause) {
          note({
            state: "failed",
            error: `Could not cancel this: ${
              cause instanceof ApiError ? cause.message : "the server did not answer."
            } It is still being followed, so you can try again.`,
          });
          return over() ? "ended" : "failed";
        } finally {
          cancelsInFlight.current.delete(promptId);
        }
      })();
      cancelsInFlight.current.set(promptId, asked);
      return asked;
    }
  }, [store, setJobs]);

  const endRun = useCallback(async (promptId: string): Promise<boolean> => {
    const find = () => store.getJobs().find((candidate) => candidate.promptId === promptId);
    // Undefined while it cannot be said. What moves it is the poll loop, which
    // gives up on a cancel that stops nothing: see CANCEL_SETTLE_MS.
    const ended = (): boolean | undefined => {
      const job = find();
      if (!job) return true;
      if (job.sending) return job.sending.absent ? true : undefined;
      if (!isActive(job)) return !lostTrackOf(job);
      return job.cancelRequest?.state === "failed" ? false : undefined;
    };
    const known = find() !== undefined;
    const outcome = await cancel(promptId);
    if (!known) return outcome === "ended";
    const from = Date.now();
    return new Promise((resolve) => {
      let leave = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (answer: boolean) => {
        leave();
        clearTimeout(timer);
        resolve(answer);
      };
      const look = () => {
        const answer = ended();
        if (answer !== undefined) settle(answer);
      };
      // The poll loop hears nothing of a run its answers leave out, nor
      // anything once it has stopped. Counted from the latest cancel, or from
      // when a run still being sent must have arrived.
      const expire = () => {
        const job = find();
        const left = Math.max(from, job?.cancelRequest?.at ?? job?.sending?.until ?? 0) + END_TIMEOUT_MS - Date.now();
        if (left > 0) {
          timer = setTimeout(expire, left);
          return;
        }
        settle(false);
        setJobs((previous) =>
          previous.map((one) =>
            one.promptId === promptId && one.cancelRequest
              ? {
                  ...one,
                  cancelRequest: {
                    state: "failed",
                    at: Date.now(),
                    error: "ComfyUI took the cancel but has not said whether this stopped. You can ask again.",
                  },
                }
              : one,
          ),
        );
      };
      leave = store.subscribe(look);
      expire();
      look();
    });
  }, [store, setJobs, cancel]);

  /** A run that was on its way is in ComfyUI's hands: into the library, or stopped if nobody wants it now. */
  const arrived = useCallback(
    (promptId: string, change: (job: Job) => Job) => {
      const unwanted = store.getJobs().find((job) => job.promptId === promptId)?.sending?.unwanted;
      setJobs((previous) =>
        previous.map((job) => (job.promptId === promptId ? change({ ...job, sending: undefined }) : job)),
      );
      if (unwanted) void cancel(promptId);
      // Or it was in another tab that nobody wanted it: storing this says so. See `mergeJob`.
      else {
        void store.saved().then(() => {
          const job = store.getJobs().find((candidate) => candidate.promptId === promptId);
          if (job && isActive(job) && job.cancelRequest?.state === "pending") void cancel(promptId);
        });
      }
    },
    [store, setJobs, cancel],
  );

  // Runs whose sending got no answer here: the request failed without saying
  // whether it was queued, or the tab that made it has gone. ComfyUI is asked
  // for the id it would have been queued under. Having it settles the matter;
  // not having it does too, but only once the request can no longer be on its
  // way. No answer leaves it open.
  const sendingIds = useMemo(
    () => tracked.filter((job) => job.sending && !job.sending.absent).map((job) => job.promptId).sort().join(","),
    [tracked],
  );
  useEffect(() => {
    if (!sendingIds) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const ids = sendingIds.split(",").filter((id) => !store.posting.has(id));
      if (ids.length > 0) {
        const { statuses } = await askStatuses(ids);
        for (const id of ids) {
          const status = statuses[id];
          if (!status || store.posting.has(id)) continue;
          if (status.state !== "unknown") arrived(id, (job) => applyStatus(job, status));
          else {
            setJobs((previous) =>
              previous.map((job) =>
                job.promptId === id && job.sending && !job.sending.absent && Date.now() > job.sending.until
                  ? { ...job, sending: { ...job.sending, absent: true } }
                  : job,
              ),
            );
          }
        }
      }
      if (!stopped) timer = setTimeout(check, SEND_CHECK_MS);
    };
    timer = setTimeout(check, SEND_CHECK_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [sendingIds, store, setJobs, arrived]);

  const send = useCallback<JobsController["send"]>(
    async (workflow, values, options, promptId) => {
      const turbo = Boolean(options.turbo);
      const asked = options.patches ?? [];
      // Over whatever the values carry, which may be a stored form's or an
      // old run's: the model is the app's now, and a retry after a refusal is
      // exactly the run that has to go out on the new one.
      const params =
        options.rewriteModel &&
        !options.localDirector &&
        workflow.params.some((param) => param.id === REWRITE_MODEL)
          ? { ...values, [REWRITE_MODEL]: options.rewriteModel }
          : values;
      const forget = () => setJobs((previous) => previous.filter((job) => job.promptId !== promptId));
      setSubmitting(true);
      setSubmitError(null);
      setSubmitErrorField(null);
      store.posting.add(promptId);

      try {
        // On record before it goes out, under the id it goes out with. From
        // here a tab that closes, or an answer that never comes, leaves an id
        // to ask ComfyUI about rather than a run nobody knows of.
        const draft: Job = {
          promptId,
          workflowId: workflow.id,
          // The modes are part of what the run was, so they belong in the name
          // that shows in the history and in the notification.
          workflowName: workflowLabel(workflow.name, { turbo, patches: asked }, workflow.patches),
          prompt: String(values.prompt ?? ""),
          turbo,
          patches: asked,
          localDirector: options.localDirector !== undefined,
          localModel: options.localDirector,
          derivedFrom: options.derivedFrom,
          musicVideo: options.musicVideo,
          hasAudio: Boolean(workflow.hasAudio),
          submittedAt: Date.now(),
          phase: "queued",
          queuePosition: null,
          outputs: [],
          resolved: params,
          estimatedSeconds: null,
          sending: { until: Date.now() + SEND_LEASE_MS },
        };
        setJobs((previous) => [draft, ...previous]);
        // Not a reason to refuse the run when it cannot be saved: the page
        // says so already. A project's own claim is, and is checked by it.
        await store.saved();

        const response = await api<GenerateResponse>("/api/generate", {
          method: "POST",
          body: JSON.stringify({
            promptId,
            workflowId: workflow.id,
            params,
            turbo,
            patches: asked,
            lowVram: Boolean(options.lowVram),
            lora: options.lora,
            tier: options.tier,
            strengths: options.strengths,
            alternateBase: options.alternateBase,
            ...(options.localDirector
              ? { director: "local", localDirector: options.localDirector }
              : {}),
          }),
        });

        // What the run got rather than what was asked for: a step count can
        // refuse a switch, and recording the request would put this generation
        // in the wrong bucket for the estimate and name a mode it did not use.
        const patches = response.patches ?? asked;
        const got: Partial<Job> = {
          workflowName: workflowLabel(workflow.name, { turbo, patches }, workflow.patches),
          patches,
          // Same rule: what was written onto the spliced nodes, not what the
          // form was showing. Two takes that differ only by a LoRA strength
          // are exactly the pair the history has to be able to tell apart.
          loras: response.loras,
          localDirector: response.localDirector === true,
          localModel: response.localModel,
          runKey: response.runKey,
          variant:
            response.variant ??
            (workflow.estimateBy
              ? String(response.resolved?.[workflow.estimateBy.param] ?? "")
              : undefined),
          resolved: response.resolved,
          estimatedSeconds: response.estimatedSeconds,
        };
        if (response.promptId !== promptId) {
          // A ComfyUI too old to take an id. The run is under its own.
          setJobs((previous) =>
            previous.map((job) => (job.promptId === promptId ? { ...job, promptId: response.promptId } : job)),
          );
        }
        arrived(response.promptId, (job) => ({ ...job, ...got }));
        return { kind: "accepted", promptId: response.promptId };
      } catch (cause) {
        setSubmitErrorField(cause instanceof ApiError ? (cause.field ?? null) : null);
        const message = cause instanceof ApiError ? cause.message : "Could not submit the job.";
        // 401 is this app's own door, which nothing gets past.
        if (cause instanceof ApiError && (cause.notQueued || cause.status === 401)) {
          forget();
          setSubmitError(message);
          return { kind: "refused" };
        }
        const { statuses } = await askStatuses([promptId]);
        const status = statuses[promptId];
        if (status && status.state !== "unknown") {
          arrived(promptId, (job) => applyStatus(job, status));
          return { kind: "accepted", promptId };
        }
        setJobs((previous) =>
          previous.map((job) =>
            job.promptId === promptId && job.sending
              ? { ...job, sending: { ...job.sending, until: Date.now() + SEND_SETTLE_MS } }
              : job,
          ),
        );
        setSubmitError(
          `${message} It is not certain whether ComfyUI queued the run. It is being asked, and the run appears in the library if it did.`,
        );
        return { kind: "uncertain" };
      } finally {
        store.posting.delete(promptId);
        setSubmitting(false);
      }
    },
    [store, setJobs, arrived],
  );

  const submit = useCallback<JobsController["submit"]>(
    async (workflow, values, options) => {
      const sent = await send(workflow, values, options ?? {}, newId());
      return sent.kind === "accepted" ? sent.promptId : null;
    },
    [send],
  );

  // Out of the library. The store drops the record too, unless a project on
  // screen is built on it: then it goes when the project does.
  const removeMany = useCallback(
    (promptIds: string[]) => {
      const doomed = new Set(promptIds);
      setJobs((previous) =>
        previous.flatMap((job) =>
          !doomed.has(job.promptId) ? [job] : store.isNeeded(job) ? [{ ...job, removed: true, favorite: undefined }] : [],
        ),
      );
    },
    [store, setJobs],
  );
  const remove = useCallback((promptId: string) => removeMany([promptId]), [removeMany]);
  const forget = useCallback(
    (promptId: string) => setJobs((previous) => previous.filter((job) => job.promptId !== promptId)),
    [setJobs],
  );

  const toggleFavorite = useCallback((promptId: string) => {
    setJobs((previous) =>
      previous.map((job) =>
        job.promptId === promptId ? { ...job, favorite: !job.favorite } : job,
      ),
    );
  }, [setJobs]);

  // Favourites survive, which is most of what marking one is for: the whole
  // reason to keep a generation is so the tidy-up does not take it.
  const clearFinished = useCallback(() => {
    removeMany(store.getJobs().filter((job) => !isActive(job) && !isFavorite(job)).map((job) => job.promptId));
  }, [store, removeMany]);

  const dismissSubmitError = useCallback(() => setSubmitError(null), []);

  const estimateFor = useCallback(
    (job: Job) => learnedEstimateSeconds(jobs, job),
    [jobs],
  );

  const tagMusicVideo = useCallback((tags: Record<string, MusicVideoTag>) => {
    setJobs((previous) => {
      if (!previous.some((job) => !job.musicVideo && tags[job.promptId])) {
        return previous;
      }
      return previous.map((job) =>
        !job.musicVideo && tags[job.promptId]
          ? { ...job, musicVideo: tags[job.promptId] }
          : job,
      );
    });
  }, [setJobs]);

  const recover = useCallback(
    (found: Record<string, { outputs: JobOutput[]; completedAt: number }>) => {
      if (Object.keys(found).length === 0) return;
      setJobs((previous) =>
        previous.map((job) => {
          const hit = found[job.promptId];
          if (!hit || !(lostTrackOf(job) || job.recovered)) return job;
          return {
            ...job,
            phase: "done" as const,
            queuePosition: null,
            outputs: hit.outputs,
            completedAt: hit.completedAt,
            error: undefined,
            lostContact: undefined,
            cancelRequest: undefined,
            recovered: true,
          };
        }),
      );
    },
    [setJobs],
  );

  return {
    jobs,
    tracked,
    store,
    storageProblem,
    activeCount: jobs.filter(isActive).length,
    estimateFor,
    submitting,
    submitError,
    submitErrorField,
    submit,
    send,
    tagMusicVideo,
    recover,
    recheckLost,
    cancel,
    endRun,
    remove,
    forget,
    removeMany,
    toggleFavorite,
    clearFinished,
    dismissSubmitError,
  };
}
