"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cancelMissed, type JobsController } from "@/hooks/use-jobs";
import type { ProjectSlot } from "@/lib/app-store";
import type { Job, MusicVideoTag } from "@/lib/jobs";
import {
  attemptOf, CLAIM_LEASE_MS, CLAIM_RENEW_MS, goingRuns, projectJobs, recordRuns, runRecord, SENT_LEASE_MS, withoutClaims, withoutUnsent,
  type Claim, type ProjectLedger,
} from "@/lib/project-ledger";
import type { ParamValue, WorkflowSummary } from "@/lib/workflows/types";
import { newId } from "@/lib/new-id";

/** One run of a project, ready to go. */
export interface ProjectRun {
  workflow: WorkflowSummary;
  values: Record<string, ParamValue>;
  options: Omit<NonNullable<Parameters<JobsController["submit"]>[2]>, "musicVideo"> & { musicVideo: MusicVideoTag };
  /** Handed to `link` once the run is accepted, by whichever tab sees that. */
  note?: Record<string, unknown>;
}

export interface Dispatch<P> {
  /** Which part of the project this is. See `unitKey`. */
  unit: string;
  /**
   * Whether it may still go out, asked of the stored project when it is
   * claimed and again right before it is sent. Stop, Redo, a new project and
   * another tab all show up here.
   */
  allow: (project: P) => boolean;
  /** What only the claim asks, because `claimed` changes the answer: a join not tried yet, a retry left. */
  once?: (project: P) => boolean;
  /** What else changes on the project with the claim, such as a retry counted. */
  claimed?: (project: P) => P;
  /**
   * What else changes on the project if it does not go out for certain. Made
   * in the same step as the claim's release, so nothing sends it again in
   * between: a chain pauses here.
   */
  failed?: (project: P) => P;
  /** The run, after whatever hand-off it needs. Null when there is nothing to send. */
  prepare: (project: P) => Promise<ProjectRun | null> | ProjectRun | null;
}

export type Dispatched =
  | { kind: "sent"; promptId: string }
  /** ComfyUI, or this app, turned it down. It was not queued. */
  | { kind: "refused" }
  /** It may have been queued. It holds its place until that is known. */
  | { kind: "uncertain" }
  /** Preparing it threw. Nothing was sent. */
  | { kind: "failed"; cause: unknown }
  /** Not this tab's to send, or no longer wanted. Nothing to report. */
  | { kind: "dropped" };

/** A run was not sent because the claim on it could not be stored first. */
export class UnsavedError extends Error {
  constructor() {
    super("This browser could not save that it was being sent, so it was not sent. Free some disk space, then try again.");
  }
}

/**
 * A project shared by every tab, and the one way its runs are sent.
 *
 * `dispatch` takes a claim on a part of the project before doing anything, in
 * a transaction no other tab can be in at the same time, so a part is only
 * ever being sent once. The claim holds the id the run goes out under. Before
 * the request leaves, the claim is checked against the project as it is by
 * then; once it is accepted, claim becomes record in one step. When this tab
 * goes away in between, another — or this one, reloaded — finishes from the
 * claim: one that never got as far as sending is let go, and one that did
 * waits for ComfyUI's word on its id.
 */
export function useProject<P extends ProjectLedger>({
  slot,
  jobs,
  link,
}: {
  slot: ProjectSlot;
  jobs: JobsController;
  /** What an accepted run changes on the project. Pure, and the same in every tab. */
  link?: (project: P, unit: string, promptId: string, claim: Claim) => P;
}) {
  const { store, tracked, send, cancel } = jobs;
  const get = useCallback(() => store.getProject(slot) as P | null, [store, slot]);
  const project = useSyncExternalStore(store.subscribe, get, get);

  const linkRef = useRef(link);
  useEffect(() => {
    linkRef.current = link;
  }, [link]);
  /** Claims this tab is working on, by the id they hold. */
  const working = useRef(new Set<string>());

  /** Replace the project whatever it is: a new one started, or this one put away. */
  const replace = useCallback(
    (next: P | null) => store.updateProject(slot, () => next),
    [store, slot],
  );
  /** Change one project, if it is still the one here. */
  const edit = useCallback(
    (id: string, change: (project: P) => P) =>
      store.updateProject(slot, (current) => (current?.id === id ? change(current as P) : current)),
    [store, slot],
  );
  /** The same, resolving once stored to the project, or null when `change` found nothing to do. Throws `UnsavedError`. */
  const commit = useCallback(
    async (id: string, change: (project: P) => P): Promise<P | null> => {
      const result = await store.commitProject(slot, (current) => (current?.id === id ? change(current as P) : current));
      if (!result) throw new UnsavedError();
      return result.after !== result.before ? (result.after as P) : null;
    },
    [store, slot],
  );

  /** Unless it has been asked for already, as it is when this tab knew of the run. */
  const cancelOnce = useCallback(
    (promptId: string) => {
      if (!store.getJobs().find((job) => job.promptId === promptId)?.cancelRequest) void cancel(promptId);
    },
    [store, cancel],
  );

  const accept = useCallback(
    (current: P, unit: string, claimId: string, job: Job): P => {
      const claim = current.sending?.[unit];
      if (claim?.promptId !== claimId) return current;
      const linked = linkRef.current?.(current, unit, job.promptId, claim) ?? current;
      return {
        ...withoutClaims(linked, [unit]),
        runs: { ...linked.runs, [job.promptId]: runRecord({ ...job, sending: undefined }) },
      };
    },
    [],
  );

  const dispatch = useCallback(
    async (projectId: string, { unit, allow, once = () => true, claimed, failed = (project) => project, prepare }: Dispatch<P>): Promise<Dispatched> => {
      const promptId = newId();
      const mine = (current: P) => current.sending?.[unit]?.promptId === promptId;
      const release = (then: (project: P) => P = (project) => project) =>
        commit(projectId, (current) => (mine(current) ? then(withoutClaims(current, [unit])) : current));
      working.current.add(promptId);
      let renewing: ReturnType<typeof setInterval> | undefined;
      try {
        const now = Date.now();
        const held = await commit(projectId, (current) => {
          if (current.sending?.[unit] || !allow(current) || !once(current)) return current;
          const next = claimed?.(current) ?? current;
          const claim: Claim = { promptId, attempt: attemptOf(next, unit), stage: "preparing", at: now };
          return { ...next, sending: { ...next.sending, [unit]: claim } };
        });
        if (!held || !mine(held)) return { kind: "dropped" };

        renewing = setInterval(() => {
          const at = Date.now();
          edit(projectId, (current) =>
            mine(current)
              ? { ...current, sending: { ...current.sending, [unit]: { ...current.sending![unit], at } } }
              : current,
          );
        }, CLAIM_RENEW_MS);
        let run: ProjectRun | null;
        try {
          run = await prepare(held);
        } catch (cause) {
          const released = await release(failed);
          return released ? { kind: "failed", cause } : { kind: "dropped" };
        } finally {
          clearInterval(renewing);
        }
        if (!run) {
          await release();
          return { kind: "dropped" };
        }

        // The hand-off took a while. Whatever happened in it counts from here.
        const { note } = run;
        const sentAt = Date.now();
        const cleared = await commit(projectId, (current) =>
          !mine(current)
            ? current
            : allow(withoutClaims(current, [unit]))
              ? { ...current, sending: { ...current.sending, [unit]: { ...current.sending![unit], stage: "sent", at: sentAt, note } } }
              : withoutClaims(current, [unit]),
        );
        if (!cleared || !mine(cleared)) {
          // Not stored is not sent, and the claim must not outlive this.
          if (!cleared) await release();
          return { kind: "dropped" };
        }

        const { attempt } = cleared.sending![unit];
        const sent = await send(
          run.workflow, run.values, { ...run.options, musicVideo: { ...run.options.musicVideo, attempt } }, promptId,
        );
        if (sent.kind === "refused") {
          const released = await release(failed);
          return released ? sent : { kind: "dropped" };
        }
        if (sent.kind === "uncertain") {
          const held = await commit(projectId, (current) => (mine(current) ? { ...failed(current) } : current));
          return held ? sent : { kind: "dropped" };
        }

        const job = store.getJobs().find((candidate) => candidate.promptId === sent.promptId);
        let unwanted = false;
        if (job) {
          await commit(projectId, (current) => {
            unwanted = mine(current) && current.sending?.[unit]?.unwanted === true;
            return accept(current, unit, promptId, job);
          });
        }
        if (unwanted) cancelOnce(sent.promptId);
        const after = get();
        if (after?.id === projectId && !after.runs?.[sent.promptId]) {
          // Accepted for an attempt that has been replaced since. Nothing will
          // use it. A project put away altogether leaves its renders be.
          void cancel(sent.promptId);
          return { kind: "dropped" };
        }
        return { kind: "sent", promptId: sent.promptId };
      } catch (cause) {
        if (!(cause instanceof UnsavedError)) throw cause;
        // Shown now and stored when that works again, so the page does not
        // keep trying. What has been sent is on record under its id already.
        edit(projectId, (current) => {
          const claim = mine(current) ? current.sending?.[unit] : undefined;
          return failed(claim?.stage === "preparing" ? withoutClaims(current, [unit]) : current);
        });
        return { kind: "failed", cause };
      } finally {
        clearInterval(renewing);
        working.current.delete(promptId);
      }
    },
    [store, get, edit, commit, accept, send, cancel, cancelOnce],
  );

  /**
   * Stop some units: those not sent yet are let go, and the rest cancelled.
   * What is going is read once the stop is stored, since this tab may not have
   * heard what another has sent. Resolves to how many could not be cancelled.
   */
  const halt = useCallback(
    async (
      projectId: string,
      wants: (unit: string) => boolean,
      change: (project: P) => P,
      /** The takes in use of what is stopped. */
      takes: (project: P, own: Job[]) => Array<Job | undefined>,
    ): Promise<number> => {
      await store.commitProject(
        slot,
        (stored) => {
          if (stored?.id !== projectId) return stored;
          const units = Object.keys(stored.sending ?? {}).filter(wants);
          const current = withoutUnsent(stored as P, units);
          const sending = Object.entries(current.sending ?? {}).map(([unit, claim]) =>
            [unit, units.includes(unit) ? { ...claim, unwanted: true } : claim]);
          return change(sending.length > 0 ? { ...current, sending: Object.fromEntries(sending) } : current);
        },
        true,
      );
      const after = get();
      if (after?.id !== projectId) return 0;
      const jobsNow = store.getJobs();
      // A claim whose run this tab has not heard of is cancelled as it is accepted.
      const claims = Object.entries(after.sending ?? {}).flatMap(([unit, claim]) =>
        wants(unit) && jobsNow.some((job) => job.promptId === claim.promptId) ? [claim] : []);
      const outcomes = await Promise.all(goingRuns(claims, takes(after, projectJobs(after, jobsNow))).map(cancel));
      return outcomes.filter(cancelMissed).length;
    },
    [store, slot, get, cancel],
  );

  // Every run of the project, and the project's record of them kept current.
  const own = useMemo(() => projectJobs(project, tracked), [project, tracked]);
  useEffect(() => {
    if (!project || recordRuns(project, own) === project) return;
    edit(project.id, (current) => recordRuns(current, own));
  }, [project, own, edit]);

  // Claims whose tab is gone, or whose sending was left open. Anything
  // outstanding is looked at again as time passes, since nothing else tells
  // this tab that another has closed.
  const [tick, setTick] = useState(0);
  const open = Object.values(project?.sending ?? {}).some((claim) => claim.stage !== "uncertain");
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => setTick((n) => n + 1), 5000);
    return () => clearInterval(timer);
  }, [open]);
  useEffect(() => {
    for (const [unit, claim] of Object.entries(project?.sending ?? {})) {
      const { promptId } = claim;
      if (!project || !promptId || claim.stage === "uncertain" || working.current.has(promptId)) continue;
      const job = tracked.find((candidate) => candidate.promptId === promptId);
      const age = Date.now() - claim.at;
      const settle = (change: (current: P) => P) =>
        edit(project.id, (current) => {
          const now = current.sending?.[unit];
          return now?.promptId === promptId && now.stage === claim.stage && now.at === claim.at && now.unwanted === claim.unwanted ? change(current) : current;
        });
      if (claim.stage === "preparing") {
        // It says itself that nothing was sent.
        if (age > CLAIM_LEASE_MS) settle((current) => withoutClaims(current, [unit]));
      } else if (job && !job.sending) {
        settle((current) => accept(current, unit, promptId, job));
        if (claim.unwanted) cancelOnce(promptId);
      } else if (job?.sending?.absent || (!job && age > SENT_LEASE_MS)) {
        // Asked for again while this was open: now that the answer is no, it may go.
        settle((current) =>
          current.sending?.[unit]?.resend
            ? {
                ...withoutClaims(current, [unit]),
                attempts: { ...current.attempts, [unit]: attemptOf(current, unit) + 1 },
              }
            : { ...current, sending: { ...current.sending, [unit]: { ...claim, stage: "uncertain" } } },
        );
      }
    }
  }, [project, tracked, tick, edit, accept, cancelOnce]);

  return { project, own, get, replace, edit, commit, dispatch, halt };
}
