"use client";

import {
  expireStale, isActive, isFavorite, lostTrackOf, parseStoredJobs, sortJobs, trimToBudget, type Job,
} from "@/lib/jobs";
import { sameData, upgradeProject, type ProjectLedger } from "@/lib/project-ledger";
import { newId } from "@/lib/new-id";
import {
  cannotGoBack, heldProject, legacyTexts, makeBackup, readBackup, stillGoing, writeTexts, type StorageBackup,
} from "@/lib/storage-backup";

/**
 * Where the history and the projects are kept: IndexedDB, one record each.
 *
 * They used to be two or three blobs in localStorage, each written whole from
 * whatever the tab had read when it opened, so of two tabs the last to write
 * won and the other's runs were gone. Here a tab writes only what it changed,
 * inside a transaction, onto the record as it is by then:
 *
 * - **A job** is changed field by field (`JobOp`), so one tab's star and
 *   another's progress both stick, and a job one tab forgot is not brought
 *   back by another's late poll.
 * - **A project** is changed by a function of the project, which is run again
 *   inside the transaction on the stored one. `commitProject` says what it
 *   found and what it left, which is what makes a claim on a submission one
 *   tab's and no other's: IndexedDB runs writing transactions one at a time.
 *
 * A BroadcastChannel then tells other tabs what to read again. It is only
 * news: nothing depends on it arriving, and it decides nothing.
 *
 * The view a tab renders is the last stored record with its own unsaved
 * changes on top, so the page never waits for the disk.
 */

const DB_NAME = "sorant";
const DB_VERSION = 1;
const STORES = ["jobs", "projects", "notices", "meta"] as const;
const OPEN_TIMEOUT_MS = 8000;
const RETRY_MS = 5000;
const NOTICE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BACKUPS = 3;

export const JOBS_KEY = "sorant-jobs";
export const PROJECT_SLOTS = [
  "sorant-music-video", "sorant-multi-scene", "sorant-long-swap", "sorant-clip-chain", "sorant-voice-chain",
] as const;
export type ProjectSlot = (typeof PROJECT_SLOTS)[number];

type JobOp =
  | { kind: "insert"; job: Job }
  | { kind: "patch"; promptId: string; fields: Partial<Job> }
  /** `seen` is the record as this tab had it. `tidied` when nobody asked: evicted, or never sent. */
  | { kind: "delete"; promptId: string; seen: Job; tidied: boolean };
type ProjectFn = (project: ProjectLedger | null) => ProjectLedger | null;
interface ProjectRow { slot: ProjectSlot; project: ProjectLedger | null }
interface Imported { key: "imported"; jobs: string[]; projects: string[]; rolledBack?: boolean }
/** Kept by a rollback: everything as it was, and what was written for the version before. */
interface BeforeRollBack { key: "before-rollback"; backup: StorageBackup; wrote: Record<string, string | null> }
interface Backup { key: string; at: number; raw: Record<string, string> }

/** What tells other tabs which records to read again. */
export interface StoreChannel {
  post(message: StoreNews): void;
  listen(hear: (message: StoreNews) => void): void;
  close(): void;
}
export interface StoreNews { jobs?: string[]; projects?: ProjectSlot[] }

/** The fields that say how a run went, as opposed to what it is or what the user did with it. */
const LIFECYCLE = new Set<keyof Job>([
  "phase", "queuePosition", "outputs", "completedAt", "startedAt", "error", "lostContact", "cancelRequest", "briefs", "recovered",
]);

/**
 * One tab's change to a job laid over the stored one. A tab can be behind: an
 * ending already stored is not undone by one that has yet to hear of it, and a
 * run known to have arrived is never again one on its way.
 */
export function mergeJob(current: Job, change: Partial<Job>): Job {
  const fields = { ...change };
  if (!current.sending) delete fields.sending;
  // Out of the library is what they asked for, of a run they did not see starred.
  if (fields.removed && isFavorite(current) && !("favorite" in fields)) delete fields.removed;
  // It arrived in one tab while another asked for it to be stopped if it did.
  if (current.sending?.unwanted && "sending" in fields && !fields.sending && isActive({ ...current, ...fields })) {
    fields.cancelRequest ??= { state: "pending", at: Date.now() };
  }
  const settled =
    current.phase === "done"
      ? !fields.recovered
      : !isActive(current) && !lostTrackOf(current) && fields.phase !== "done";
  if (!settled) return { ...current, ...fields };
  const kept = Object.fromEntries(Object.entries(fields).filter(([key]) => !LIFECYCLE.has(key as keyof Job)));
  return { ...current, ...kept };
}

/** Whether a job has become something the tab deleting it had not seen, and so did not decide about. */
function outdated(current: Job, { seen, tidied }: { seen: Job; tidied: boolean }): boolean {
  if (tidied) return !sameData(current, seen);
  return (isFavorite(current) && !isFavorite(seen)) || (isActive(current) && !isActive(seen));
}

function applyOp(current: Job | undefined, op: JobOp): Job | undefined {
  if (op.kind === "insert") return current ? mergeJob(current, op.job) : op.job;
  if (op.kind === "delete") return current && outdated(current, op) ? current : undefined;
  return current && mergeJob(current, op.fields);
}
const idOf = (op: JobOp) => (op.kind === "insert" ? op.job.promptId : op.promptId);

function changedFields(before: Job, after: Job): Partial<Job> | null {
  const fields: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof Job>) {
    if (!sameData(before[key], after[key])) fields[key] = after[key];
  }
  return Object.keys(fields).length > 0 ? (fields as Partial<Job>) : null;
}

const byId = (rows: Iterable<readonly [string, ProjectLedger | null]>): Record<string, ProjectLedger> =>
  Object.fromEntries([...rows].flatMap(([slot, project]) => (project ? [[slot, project]] : [])));

/** Whether a history can be read at all, as opposed to having nothing in it. */
const isList = (raw: string | undefined): boolean => {
  try {
    return Array.isArray(JSON.parse(raw ?? ""));
  } catch {
    return false;
  }
};

const asked = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The browser gave up on saving."));
    tx.onerror = () => reject(tx.error);
  });

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The browser's storage did not open.")), OPEN_TIMEOUT_MS);
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      const keys = { jobs: "promptId", projects: "slot", notices: "key", meta: "key" };
      for (const name of STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: keys[name] });
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      resolve(request.result);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
  });
}

function broadcast(): StoreChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const channel = new BroadcastChannel("sorant-store");
  return {
    post: (message) => channel.postMessage(message),
    listen: (hear) => {
      channel.onmessage = (event: MessageEvent<StoreNews>) => hear(event.data);
    },
    close: () => channel.close(),
  };
}

export class AppStore {
  private jobs: Job[] = [];
  private projects = new Map<ProjectSlot, ProjectLedger | null>();
  /** As last read from the disk; what the tab renders is this with the unsaved on top. */
  private savedJobs = new Map<string, Job>();
  private savedProjects = new Map<ProjectSlot, ProjectLedger | null>();
  private unsavedJobs: JobOp[] = [];
  private unsavedProjects = new Map<ProjectSlot, ProjectFn[]>();
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** Why nothing is being kept, when nothing is. */
  private problem: string | null = null;
  /** Runs this tab is sending at the moment, whose answer it will have itself. */
  readonly posting = new Set<string>();

  private constructor(
    private db: IDBDatabase | null,
    private channel: StoreChannel | null,
  ) {}

  static async open({
    factory = typeof indexedDB === "undefined" ? undefined : indexedDB,
    channel,
  }: { factory?: IDBFactory; channel?: StoreChannel } = {}): Promise<AppStore> {
    let db: IDBDatabase | null = null;
    try {
      if (!factory) throw new Error("This browser has no IndexedDB.");
      db = await openDatabase(factory);
      const store = new AppStore(db, channel ?? broadcast());
      await store.importLegacy();
      await store.hydrate();
      return store;
    } catch (cause) {
      db?.close();
      console.error("Storage is unavailable:", cause);
      const store = new AppStore(null, null);
      store.loadUnsaved();
      store.problem =
        "This browser is not letting Soran’t save anything, so the library and any project last only until this tab closes. " +
        "Private windows and blocked site data both do this. Use one tab, and allow storage for this site to keep your work.";
      return store;
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  private changed() {
    for (const listener of [...this.listeners]) listener();
  }

  /** Every job on record, newest first, the ones out of the library included. */
  getJobs = (): Job[] => this.jobs;
  getProject = (slot: ProjectSlot): ProjectLedger | null => this.projects.get(slot) ?? null;
  getProblem = (): string | null => this.problem;

  private liveProjects() {
    return new Set([...this.projects.values()].flatMap((project) => project?.id ?? []));
  }
  /** Whether a job is more than a library entry: a project still on screen is built on it. */
  isNeeded = (job: Job): boolean => job.musicVideo !== undefined && this.liveProjects().has(job.musicVideo.projectId);

  updateJobs(change: (jobs: Job[]) => Job[]): void {
    const before = this.jobs;
    const live = this.liveProjects();
    const needed = (job: Job) => job.musicVideo !== undefined && live.has(job.musicVideo.projectId);
    const changed = change(before);
    let after = changed.filter(
      // Out of the library, and nothing needs it any more; or sent, never
      // arrived, and nobody is waiting to hear so.
      (job) => !((job.removed && !isActive(job)) || job.sending?.absent) || needed(job),
    );
    if (after.length > before.length) after = trimToBudget(after, undefined, needed);
    if (after.length === before.length && after.every((job, index) => job === before[index])) return;

    const had = new Map(before.map((job) => [job.promptId, job]));
    const ops: JobOp[] = [];
    for (const job of after) {
      const old = had.get(job.promptId);
      had.delete(job.promptId);
      if (old === job) continue;
      if (!old) ops.push({ kind: "insert", job });
      else {
        const fields = changedFields(old, job);
        if (fields) ops.push({ kind: "patch", promptId: job.promptId, fields });
      }
    }
    const wanted = new Set(changed.map((job) => job.promptId));
    for (const [promptId, seen] of had) ops.push({ kind: "delete", promptId, seen, tidied: wanted.has(promptId) });
    this.jobs = after;
    if (ops.length > 0) {
      this.unsavedJobs.push(...ops);
      void this.flushJobs();
    }
    this.changed();
  }

  private flushJobs(): Promise<boolean> {
    return this.run(async () => {
      const ops = this.unsavedJobs;
      if (ops.length === 0) return;
      const ids = [...new Set(ops.map(idOf))];
      const stored = new Map<string, Job | undefined>();
      if (this.db) {
        const tx = this.db.transaction("jobs", "readwrite");
        const done = finished(tx);
        done.catch(() => undefined);
        const table = tx.objectStore("jobs");
        const batch = [...ops];
        await Promise.all(ids.map(async (id) => stored.set(id, (await asked(table.get(id))) as Job | undefined)));
        for (const op of batch) stored.set(idOf(op), applyOp(stored.get(idOf(op)), op));
        for (const [id, job] of stored) if (job) table.put(job); else table.delete(id);
        await done;
        this.unsavedJobs = this.unsavedJobs.slice(batch.length);
      } else {
        for (const id of ids) stored.set(id, this.savedJobs.get(id));
        for (const op of ops) stored.set(idOf(op), applyOp(stored.get(idOf(op)), op));
        this.unsavedJobs = [];
      }
      this.adoptJobs(stored);
      this.channel?.post({ jobs: ids });
    });
  }

  private adoptJobs(stored: Map<string, Job | undefined>) {
    const view = new Map(this.jobs.map((job) => [job.promptId, job]));
    let moved = false;
    for (const [id, saved] of stored) {
      if (saved) this.savedJobs.set(id, saved);
      else this.savedJobs.delete(id);
      let next = saved;
      for (const op of this.unsavedJobs) if (idOf(op) === id) next = applyOp(next, op);
      const shown = view.get(id);
      if (sameData(shown, next)) continue;
      moved = true;
      if (next) view.set(id, next);
      else view.delete(id);
    }
    if (!moved) return;
    this.jobs = sortJobs([...view.values()]);
    this.changed();
  }

  /** Change a project now and store it when that works. `change` may run more than once, so it must be pure. */
  updateProject(slot: ProjectSlot, change: ProjectFn): void {
    void this.commitProject(slot, change, true);
  }

  /**
   * Change a project, and say what the change was made to and what came of it
   * once it is safely stored — null if it could not be, and then it was not
   * made. Reading `after` is how a tab learns whether its claim is the one
   * that stands. `change` may run more than once, so it must be pure.
   */
  async commitProject(
    slot: ProjectSlot,
    change: ProjectFn,
    /** Hold on to it when it cannot be stored, and try again. */
    keep = false,
  ): Promise<{ before: ProjectLedger | null; after: ProjectLedger | null } | null> {
    const was = this.getProject(slot);
    const next = change(was);
    const pending = this.unsavedProjects.get(slot) ?? [];
    pending.push(change);
    this.unsavedProjects.set(slot, pending);
    this.showProject(slot, next);

    let result: { before: ProjectLedger | null; after: ProjectLedger | null } | null = null;
    const saved = await this.run(async () => {
      const fns = this.unsavedProjects.get(slot) ?? [];
      const at = fns.indexOf(change);
      if (at < 0) return;
      let project: ProjectLedger | null;
      const step = (stored: ProjectLedger | null) => {
        let value = stored;
        for (const fn of fns.slice(0, at + 1)) {
          const before = value;
          value = fn(value);
          result = { before, after: value };
        }
        return value;
      };
      if (this.db) {
        const tx = this.db.transaction("projects", "readwrite");
        const done = finished(tx);
        done.catch(() => undefined);
        const table = tx.objectStore("projects");
        const stored = ((await asked(table.get(slot))) as ProjectRow | undefined)?.project ?? null;
        project = step(stored);
        const wrote = !sameData(project, stored);
        if (wrote) table.put({ slot, project } satisfies ProjectRow);
        await done;
        if (wrote) this.channel?.post({ projects: [slot] });
      } else {
        project = step(this.savedProjects.get(slot) ?? null);
      }
      fns.splice(0, at + 1);
      this.adoptProject(slot, project);
    });
    if (saved || keep) return saved ? result : null;
    const fns = this.unsavedProjects.get(slot) ?? [];
    const at = fns.indexOf(change);
    if (at >= 0) fns.splice(at, 1);
    this.adoptProject(slot, this.savedProjects.get(slot) ?? null);
    return null;
  }

  private adoptProject(slot: ProjectSlot, saved: ProjectLedger | null) {
    this.savedProjects.set(slot, saved);
    this.showProject(slot, (this.unsavedProjects.get(slot) ?? []).reduce<ProjectLedger | null>((p, fn) => fn(p), saved));
  }

  private showProject(slot: ProjectSlot, next: ProjectLedger | null) {
    const shown = this.getProject(slot);
    if (sameData(shown, next)) return;
    this.projects.set(slot, next);
    // A project put away lets go of the runs only it was keeping.
    if (shown?.id !== next?.id) this.updateJobs((jobs) => jobs);
    this.changed();
  }

  /** True for the first caller, in any tab, to ask with this key. */
  async claimNotice(key: string): Promise<boolean> {
    if (!this.db) return true;
    let first = false;
    const saved = await this.run(async () => {
      if (!this.db) return;
      const tx = this.db.transaction("notices", "readwrite");
      const done = finished(tx);
      done.catch(() => undefined);
      const table = tx.objectStore("notices");
      const seen = await asked(table.get(key));
      if (!seen) table.put({ key, at: Date.now() });
      await done;
      first = !seen;
    });
    return !saved || first;
  }

  /** Resolves once everything asked for so far is stored, to whether it was. */
  async saved(): Promise<boolean> {
    return (await this.flushJobs()) && this.unsavedJobs.length === 0;
  }

  /** One thing at a time, in the order asked. False when it failed; it is then tried again with the next. */
  private run(work: () => Promise<void>): Promise<boolean> {
    const next = this.queue.then(async () => {
      if (this.closed) return false;
      try {
        await work();
        if (this.db && this.problem && this.unsavedJobs.length === 0) {
          this.problem = null;
          this.changed();
        }
        return true;
      } catch (cause) {
        console.error("Could not save:", cause);
        this.problem =
          "This browser could not save the last change. It is tried again every few seconds; until this message goes, " +
          "keep this tab open. Freeing disk space usually fixes it.";
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.tryAgain(), RETRY_MS);
        this.changed();
        return false;
      }
    });
    this.queue = next;
    return next;
  }

  private tryAgain() {
    void this.flushJobs();
    for (const [slot, fns] of this.unsavedProjects) if (fns.length > 0) this.updateProject(slot, (project) => project);
  }

  private async hydrate() {
    const db = this.db!;
    this.channel?.listen((news) => void this.hear(news));
    // A newer version of the app wants to change the database's shape.
    db.onversionchange = () => this.retire();
    db.onclose = () => this.retire();
    const tx = db.transaction(["jobs", "projects"], "readonly");
    const [jobs, rows] = await Promise.all([
      asked(tx.objectStore("jobs").getAll()) as Promise<Job[]>,
      asked(tx.objectStore("projects").getAll()) as Promise<ProjectRow[]>,
    ]);
    for (const { slot, project } of rows) {
      this.savedProjects.set(slot, project);
      this.projects.set(slot, project);
    }
    this.savedJobs = new Map(jobs.map((job) => [job.promptId, job]));
    this.jobs = sortJobs(jobs);
    this.updateJobs(expireStale);
    void this.run(async () => {
      const notices = db.transaction("notices", "readwrite").objectStore("notices");
      const old = Date.now() - NOTICE_KEEP_MS;
      for (const notice of (await asked(notices.getAll())) as Array<{ key: string; at: number }>) {
        if (notice.at < old) notices.delete(notice.key);
      }
    });
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onVisible);
  }

  private retire() {
    this.close();
    this.problem = "Soran’t was updated or its storage was cleared in another tab. Reload this page before going on: nothing here is being saved.";
    this.changed();
  }

  // A tab the browser froze may have missed the news.
  private onVisible = () => {
    if (document.visibilityState === "visible") void this.refresh();
  };

  /** Read everything again. */
  refresh(): Promise<boolean> {
    return this.run(async () => {
      if (!this.db) return;
      const tx = this.db.transaction(["jobs", "projects"], "readonly");
      const [jobs, rows] = await Promise.all([
        asked(tx.objectStore("jobs").getAll()) as Promise<Job[]>,
        asked(tx.objectStore("projects").getAll()) as Promise<ProjectRow[]>,
      ]);
      for (const { slot, project } of rows) this.adoptProject(slot, project);
      const stored = new Map<string, Job | undefined>([...this.savedJobs.keys()].map((id) => [id, undefined]));
      for (const job of jobs) stored.set(job.promptId, job);
      this.adoptJobs(stored);
    });
  }

  private hear(news: StoreNews): Promise<boolean> {
    return this.run(async () => {
      if (!this.db) return;
      const tx = this.db.transaction(["jobs", "projects"], "readonly");
      const [jobs, rows] = await Promise.all([
        Promise.all((news.jobs ?? []).map(async (id) =>
          [id, (await asked(tx.objectStore("jobs").get(id))) as Job | undefined] as const)),
        Promise.all((news.projects ?? []).map((slot) =>
          asked(tx.objectStore("projects").get(slot)) as Promise<ProjectRow | undefined>)),
      ]);
      for (const row of rows) if (row) this.adoptProject(row.slot, row.project);
      if (jobs.length > 0) this.adoptJobs(new Map(jobs));
    });
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    this.channel?.close();
    this.db?.close();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onVisible);
  }

  /** What localStorage holds from before, as it is. */
  private static legacy(): Record<string, string> {
    const raw: Record<string, string> = {};
    try {
      for (const key of [JOBS_KEY, ...PROJECT_SLOTS]) {
        const value = localStorage.getItem(key);
        if (value !== null) raw[key] = value;
      }
    } catch {
      // No localStorage either: nothing to bring over.
    }
    return raw;
  }

  private static read(raw: Record<string, string>, hold = false, slots: readonly ProjectSlot[] = PROJECT_SLOTS) {
    let jobs = parseStoredJobs(raw[JOBS_KEY]);
    const projects = new Map<ProjectSlot, ProjectLedger>();
    for (const slot of slots) {
      try {
        const old = JSON.parse(raw[slot] ?? "null") as (ProjectLedger & Record<string, unknown>) | null;
        // A swap from the earlier, unchained form has `slices`, not segments.
        if (!old?.id || !(Array.isArray(old.windows) || Array.isArray(old.segments) || Array.isArray(old.scenes))) continue;
        const upgraded = upgradeProject(old, jobs, Date.now(), hold);
        jobs = upgraded.jobs;
        projects.set(slot, upgraded.project);
      } catch {
        // Unreadable, as it was to the version that wrote it. The backup has it.
      }
    }
    return { jobs, projects };
  }

  /**
   * Bring over what the versions before IndexedDB kept in localStorage.
   *
   * Runs on every load and does nothing twice: what has been brought over is
   * listed, so a tab still on the old version, writing its blobs back, brings
   * back neither a job nor a project that has been cleared since. The old keys
   * are removed only once the new records have been read back and match, and
   * their text is kept as it was under `backup:` — see docs/development.md for
   * going back.
   */
  private async importLegacy() {
    const db = this.db!;
    for (let round = 0; round < 3; round += 1) {
      const raw = AppStore.legacy();
      if (Object.keys(raw).length === 0) return;

      const tx = db.transaction([...STORES], "readwrite");
      const done = finished(tx);
      done.catch(() => undefined);
      const meta = tx.objectStore("meta");
      const [listed, before, storedJobs, rows, keys] = await Promise.all([
        asked(meta.get("imported")) as Promise<Imported | undefined>,
        asked(meta.get("before-rollback")) as Promise<BeforeRollBack | undefined>,
        asked(tx.objectStore("jobs").getAll()) as Promise<Job[]>,
        asked(tx.objectStore("projects").getAll()) as Promise<ProjectRow[]>,
        asked(meta.getAllKeys()) as Promise<string[]>,
      ]);
      // After a rollback the old version's word is the newer one, where it has
      // said anything: what still reads as it was written stands as it is here.
      const wrote = listed?.rolledBack ? before?.wrote : undefined;
      const over = wrote !== undefined;
      const { jobs, projects } = AppStore.read(raw, false, over ? PROJECT_SLOTS.filter((slot) => raw[slot] !== wrote[slot]) : undefined);
      const seen = { jobs: new Set(listed?.jobs), projects: new Set(listed?.projects) };
      const held = new Set(storedJobs.map((job) => job.promptId));
      const taken = new Set(rows.flatMap((row) => (row.project ? [row.slot] : [])));
      let newJobs = jobs.filter((job) => !(held.has(job.promptId) || seen.jobs.has(job.promptId)));
      const newProjects = [...projects].filter(([slot, project]) => over || !(taken.has(slot) || seen.projects.has(project.id)));
      if (over) {
        const given = new Map(parseStoredJobs(wrote[JOBS_KEY]).map((job) => [job.promptId, job]));
        // Gone or cut short is not the old version clearing its history.
        if (raw[JOBS_KEY] === wrote[JOBS_KEY] || !isList(raw[JOBS_KEY])) newJobs = [];
        else {
          const kept = new Set(jobs.map((job) => job.promptId));
          for (const id of held) if (given.has(id) && !kept.has(id)) tx.objectStore("jobs").delete(id);
          newJobs = jobs.flatMap((job) => {
            if (held.has(job.promptId) && sameData(job, given.get(job.promptId))) return [];
            const removed = storedJobs.find((one) => one.promptId === job.promptId)?.removed;
            return [removed && !isFavorite(job) ? { ...job, removed } : job];
          });
        }
        for (const slot of taken) if (wrote[slot] && raw[slot] === undefined) tx.objectStore("projects").put({ slot, project: null } satisfies ProjectRow);
      }
      for (const job of newJobs) tx.objectStore("jobs").put(job);
      for (const [slot, project] of newProjects) tx.objectStore("projects").put({ slot, project } satisfies ProjectRow);
      const backups = keys.filter((key) => String(key).startsWith("backup:")).sort();
      // The first is the one to keep; later ones are an old tab's leftovers.
      if (backups.length >= MAX_BACKUPS) meta.delete(backups[1]);
      const backupKey = `backup:${String(Date.now()).padStart(15, "0")}:${newId()}`;
      meta.put({ key: backupKey, at: Date.now(), raw } satisfies Backup);
      if (over) meta.put({ key: "imported", jobs: [], projects: [] } satisfies Imported);
      await done;

      const check = db.transaction([...STORES], "readonly");
      const [backup, savedJobs, savedRows] = await Promise.all([
        asked(check.objectStore("meta").get(backupKey)) as Promise<Backup | undefined>,
        Promise.all(newJobs.map((job) => asked(check.objectStore("jobs").get(job.promptId)))),
        Promise.all(newProjects.map(([slot]) => asked(check.objectStore("projects").get(slot)) as Promise<ProjectRow | undefined>)),
      ]);
      // Another tab may have moved a record on since, so it is there that
      // counts for those; the backup is nobody else's and must match.
      const whole =
        sameData(backup?.raw, raw) &&
        savedJobs.every(Boolean) &&
        savedRows.every(Boolean);
      if (!whole) throw new Error("What was brought over from the old storage did not read back the same.");
      // Listed only now: what is listed is never brought over again.
      const list = db.transaction("meta", "readwrite");
      const listing = finished(list);
      listing.catch(() => undefined);
      const now = (await asked(list.objectStore("meta").get("imported"))) as Imported | undefined;
      list.objectStore("meta").put({
        key: "imported",
        jobs: [...new Set([...(now?.jobs ?? []), ...jobs.map((job) => job.promptId)])],
        projects: [...new Set([...(now?.projects ?? []), ...[...projects.values()].map((project) => project.id)])],
      } satisfies Imported);
      await listing;

      if (sameData(AppStore.legacy(), raw)) {
        for (const key of Object.keys(raw)) localStorage.removeItem(key);
        return;
      }
      // A tab on the old version wrote in between. Again, with what it wrote.
    }
  }

  /** With nowhere to save, what the old storage has is shown, and its projects held. */
  private loadUnsaved() {
    const { jobs, projects } = AppStore.read(AppStore.legacy(), true);
    this.jobs = expireStale(sortJobs(jobs));
    this.savedJobs = new Map(this.jobs.map((job) => [job.promptId, job]));
    for (const [slot, project] of projects) {
      this.projects.set(slot, project);
      this.savedProjects.set(slot, project);
    }
  }

  /** Everything as it is stored, by one reading of the database. */
  private async stored(): Promise<StorageBackup> {
    if (!this.db) return makeBackup(this.jobs, byId(this.projects));
    const tx = this.db.transaction(["jobs", "projects"], "readonly");
    return AppStore.whole(tx);
  }
  private static async whole(tx: IDBTransaction): Promise<StorageBackup> {
    const [jobs, rows] = await Promise.all([
      asked(tx.objectStore("jobs").getAll()) as Promise<Job[]>,
      asked(tx.objectStore("projects").getAll()) as Promise<ProjectRow[]>,
    ]);
    return makeBackup(sortJobs(jobs), byId(rows.map((row) => [row.slot, row.project] as const)));
  }
  private async allSaved(): Promise<boolean> {
    if (!(await this.saved())) return false;
    await this.queue;
    // Jobs again: storing a project can let go of some, and others may have moved on.
    return this.unsavedJobs.length === 0 && [...this.unsavedProjects.values()].every((fns) => fns.length === 0);
  }

  /**
   * Write everything back the way the versions before IndexedDB read it, for
   * going back to one: all of it, checked, or none. Its chains come back
   * paused: that version takes a part with no job for one to send. What is
   * stored here stays, and a copy of it as it was, for coming forward again.
   * See "Rolling back" in docs/development.md.
   */
  async rollBack(): Promise<string> {
    const refuse = (why: string) =>
      new Error(`Not rolled back. ${why} Nothing was changed, and this version goes on working. \`await sorantStorage.backUp()\` downloads a copy of everything.`);
    if (!this.db) throw refuse("This browser is not storing anything for this page.");
    if (!(await this.allSaved())) throw refuse("The last change could not be saved yet.");
    const all = await this.stored();
    const why = cannotGoBack(all);
    if (why) throw refuse(why);

    const texts = legacyTexts(JOBS_KEY, PROJECT_SLOTS, all);
    const previous = AppStore.legacy();
    let undo: () => void;
    try {
      undo = writeTexts(texts);
    } catch (cause) {
      throw refuse(`The browser would not take all of it (${cause instanceof Error ? cause.message : cause}).`);
    }
    try {
      const tx = this.db.transaction(["jobs", "projects", "meta"], "readwrite");
      const done = finished(tx);
      done.catch(() => undefined);
      const now = await AppStore.whole(tx);
      if (!sameData([now.jobs, now.projects], [all.jobs, all.projects])) {
        tx.abort();
        throw new Error("Another tab changed something meanwhile. Close the others.");
      }
      const meta = tx.objectStore("meta");
      const listed = (await asked(meta.get("imported"))) as Imported | undefined;
      meta.put({ key: "before-rollback", backup: { ...all, localStorage: previous }, wrote: texts } satisfies BeforeRollBack);
      meta.put({ jobs: [], projects: [], ...listed, key: "imported", rolledBack: true } satisfies Imported);
      await done;
    } catch (cause) {
      undo();
      throw refuse(`It could not be marked as done (${cause instanceof Error ? cause.message : cause}).`);
    }
    this.close();
    this.problem = "Rolled back. Close every tab of this version and open the earlier one.";
    this.changed();

    // Counted from what is there now, not from what was meant.
    const jobs = parseStoredJobs(localStorage.getItem(JOBS_KEY)).length;
    const projects = PROJECT_SLOTS.filter((slot) => localStorage.getItem(slot) !== null).length;
    const left = all.jobs.length - jobs;
    const going = stillGoing(all.jobs);
    return [
      `Wrote ${jobs} jobs and ${projects} projects, and read them back.`,
      left > 0 ? `${left} never reached ComfyUI and were left out.` : "",
      going > 0 ? `${going} still rendering: the earlier version follows them.` : "",
      "Chains are paused. Close every tab of this version now.",
    ].filter(Boolean).join(" ");
  }

  /** Everything stored, as text for a file. Refused while a change is not stored, as the file would be without it. */
  async backUp(): Promise<{ text: string; jobs: number; projects: number }> {
    if (!(await this.allSaved())) {
      throw new Error(`Not backed up: the file would be missing a change. ${this.problem ?? "It is still being saved."} Then run backUp() again.`);
    }
    const all = await this.stored();
    const before = this.db
      ? ((await asked(this.db.transaction("meta", "readonly").objectStore("meta").get("before-rollback"))) as BeforeRollBack | undefined)
      : undefined;
    const text = JSON.stringify({ ...all, localStorage: AppStore.legacy(), beforeRollBack: before?.backup } satisfies StorageBackup, null, 1);
    return { text, jobs: all.jobs.length, projects: Object.keys(all.projects).length };
  }

  /**
   * Add what a backup has and this browser does not. A run already here, or a
   * project where there is one, is left as it is; projects come back held.
   */
  async restore(text: string): Promise<string> {
    const backup = readBackup(text);
    if (!this.db) throw new Error("This browser is not storing anything for this page, so there is nowhere to restore to.");
    if (!(await this.allSaved())) throw new Error("The last change could not be saved yet. Nothing was restored.");
    const tx = this.db.transaction(["jobs", "projects"], "readwrite");
    const done = finished(tx);
    done.catch(() => undefined);
    const here = await AppStore.whole(tx);
    const known = new Set(here.jobs.map((job) => job.promptId));
    const jobs = backup.jobs.filter((job) => !known.has(job.promptId));
    const slots = PROJECT_SLOTS.filter((slot) => backup.projects[slot]);
    const projects = slots.filter((slot) => !here.projects[slot]).map((slot) => ({ slot, project: heldProject(backup.projects[slot]) }));
    for (const job of jobs) tx.objectStore("jobs").put(job);
    for (const row of projects) tx.objectStore("projects").put(row satisfies ProjectRow);
    await done;
    await this.refresh();
    this.channel?.post({ jobs: jobs.map((job) => job.promptId), projects: projects.map((row) => row.slot) });
    const now = await this.stored();
    const back = new Set(now.jobs.map((job) => job.promptId));
    const missing = jobs.filter((job) => !back.has(job.promptId)).length;
    const skipped = slots.length - projects.length;
    return [
      `Restored ${jobs.length - missing} jobs and ${projects.length} project${projects.length === 1 ? "" : "s"}.`,
      jobs.length < backup.jobs.length ? `${backup.jobs.length - jobs.length} jobs were here already.` : "",
      skipped > 0 ? `${skipped} project${skipped === 1 ? " was" : "s were"} left out, as there is one in its place: start that over first to have it.` : "",
      missing > 0 ? `${missing} did not stay.` : "",
    ].filter(Boolean).join(" ");
  }
}

let current: AppStore | null = null;
let opening: Promise<AppStore> | null = null;

/** Open the store this page uses. Once: later calls get the same one. */
export function openAppStore(): Promise<AppStore> {
  opening ??= AppStore.open().then((store) => {
    current = store;
    if (typeof window !== "undefined") {
      (window as unknown as { sorantStorage: object }).sorantStorage = {
        rollBack: () => store.rollBack(),
        backUp: async () => {
          const { text, jobs, projects } = await store.backUp();
          const link = document.createElement("a");
          link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
          link.download = `sorant-backup-${new Date().toISOString().slice(0, 10)}.json`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
          return `Downloading ${link.download}: ${jobs} jobs and ${projects} projects.`;
        },
        /** Asks for the file, at the top of the page. */
        restore: () =>
          new Promise<string>((resolve, reject) => {
            const input = document.createElement("input");
            input.type = "file";
            input.accept = ".json,application/json";
            input.setAttribute("aria-label", "Backup to restore");
            input.onchange = () => {
              input.remove();
              void (input.files?.[0]?.text() ?? Promise.reject(new Error("No file."))).then((text) => store.restore(text)).then(resolve, reject);
            };
            document.body.prepend(input);
            input.click();
          }),
      };
    }
    return store;
  });
  return opening;
}

/** The store, which `openAppStore` must have opened. Studio waits for it before anything reads. */
export function appStore(): AppStore {
  if (!current) throw new Error("The store is not open yet.");
  return current;
}

/** For tests: a store of the test's own as the page's. */
export function setAppStore(store: AppStore | null): void {
  current = store;
  opening = store ? Promise.resolve(store) : null;
}
