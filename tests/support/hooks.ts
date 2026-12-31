/**
 * Runs the app's hooks under the real React, on a clock the test moves.
 *
 * The probe component draws nothing, so React only needs a document to hang its
 * event listeners on, not a DOM: this stands in for one, and saves the repo a
 * dependency on jsdom. Import this before anything that imports React.
 */
import { mock } from "node:test";
import { IDBFactory } from "fake-indexeddb";

class Store {
  private items = new Map<string, string>();
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => void this.items.set(key, String(value));
  removeItem = (key: string) => void this.items.delete(key);
  clear = () => this.items.clear();
}
const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
const listeners = { addEventListener() {}, removeEventListener() {} };
const document: Record<string, unknown> = {
  ...listeners,
  nodeType: 9,
  nodeName: "#document",
  visibilityState: "visible",
  activeElement: null,
  createElement: () => ({ ...listeners, style: {}, setAttribute() {} }),
};
document.documentElement = { ...listeners, nodeType: 1, nodeName: "HTML", style: {} };
document.defaultView = globalThis;
define("window", globalThis);
define("document", document);
define("HTMLIFrameElement", class {});
define("localStorage", new Store());
define("sessionStorage", new Store());
define("IS_REACT_ACT_ENVIRONMENT", true);

/** The app's tabs, as far as storage goes: one database, and news between the stores open on it. */
const realImmediate = setImmediate;
let disk = new IDBFactory();
let ears = new Set<(news: object) => void>();
export const theDisk = () => disk;
export function channel() {
  let mine: ((news: object) => void) | undefined;
  return {
    post: (news: object) => {
      for (const hear of [...ears]) if (hear !== mine) realImmediate(() => hear(structuredClone(news)));
    },
    listen: (hear: (news: object) => void) => {
      mine = hear;
      ears.add(hear);
    },
    close: () => void (mine && ears.delete(mine)),
  };
}

// After the globals above, which React DOM reads as it loads.
/* eslint-disable @typescript-eslint/no-require-imports */
const React = require("react") as typeof import("react");
const { createRoot } = require("react-dom/client") as typeof import("react-dom/client");

const { AppStore, setAppStore } = require("../../src/lib/app-store") as typeof import("../../src/lib/app-store");
export type Tab = import("../../src/lib/app-store").AppStore;

const settle = async () => {
  for (let i = 0; i < 40; i += 1) await new Promise<void>((done) => realImmediate(done));
};

export const NOW = 1_800_000_000_000;

export interface Mounted<T> {
  readonly current: T;
  /** Do something inside React's `act`, and let what it started settle. */
  act: (work: () => unknown) => Promise<void>;
  /** Move the clock, letting every poll on the way answer. */
  advance: (ms: number) => Promise<void>;
  unmount: () => Promise<void>;
  /** The tab's storage. Closing it, with `unmount`, is the tab going away. */
  tab: Tab;
}

/** Open the store the way a page loading does, migration and all. */
export async function openTab(factory: IDBFactory | undefined = disk): Promise<Tab> {
  const opening = AppStore.open({ factory, channel: channel() as never });
  let store: Tab | undefined;
  void opening.then((opened) => (store = opened));
  while (!store) await settle();
  return store;
}

/** Mount a hook in a tab: a page of its own, freshly loaded, unless given one. */
export async function mount<T>(useHook: (tab: Tab) => T, tab?: Tab): Promise<Mounted<T>> {
  const store = tab ?? (await openTab());
  setAppStore(store);
  let current!: T;
  const Probe = () => {
    current = useHook(store);
    return null;
  };
  const container = { ...listeners, nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: document };
  const root = createRoot(container as unknown as Element);
  const act = (work: () => unknown) =>
    React.act(async () => {
      await work();
      await settle();
    });
  await act(() => root.render(React.createElement(Probe)));
  return {
    get current() {
      return current;
    },
    tab: store,
    act,
    advance: async (ms) => {
      for (let left = ms; left > 0; left -= 100) {
        await act(() => mock.timers.tick(Math.min(100, left)));
      }
    },
    unmount: async () => {
      await act(() => root.unmount());
      store.close();
    },
  };
}

export function useFakeClock() {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
}
export function restoreClock() {
  mock.timers.reset();
  localStorage.clear();
  disk = new IDBFactory();
  ears = new Set();
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** The app's own API as the browser sees it. Each handler gets the URL and the parsed body. */
type Handler = (url: URL, body: Record<string, unknown>) => unknown;
export function installApi(handlers: Record<string, Handler>) {
  const calls: Array<{ path: string; url: URL; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.test");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    calls.push({ path: url.pathname, url, body });
    const handler = handlers[url.pathname];
    if (!handler) throw new Error(`Unexpected call: ${url.pathname}`);
    const answer = await handler(url, body);
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof fetch;
  return {
    calls,
    to: (path: string) => calls.filter((call) => call.path === path),
  };
}

export const failure = (status: number, error: string) => Response.json({ error }, { status });

export const idsOf = (url: URL) => (url.searchParams.get("promptIds") ?? "").split(",").filter(Boolean);
/** An answer to `/api/status`, with a state for each id asked about. */
export const answerAll = (url: URL, stateOf: (id: string) => object | undefined) => ({
  statuses: Object.fromEntries(
    idsOf(url).flatMap((id) => {
      const status = stateOf(id);
      return status ? [[id, { queuePosition: null, outputs: [], ...status }]] : [];
    }),
  ),
});

export function storedJob(promptId: string, extra: Record<string, unknown> = {}) {
  return {
    promptId,
    workflowId: "minimax-h3",
    workflowName: "Text to Video",
    prompt: "a boat",
    hasAudio: true,
    submittedAt: NOW - 120_000,
    phase: "queued",
    queuePosition: null,
    outputs: [],
    resolved: {},
    estimatedSeconds: null,
    ...extra,
  };
}
/** The history as a version before IndexedDB left it; the next tab to open brings it over. */
export const store = (jobs: unknown[]) => localStorage.setItem("sorant-jobs", JSON.stringify(jobs));
export const lost = { phase: "error", lostContact: true, error: "Gave up after 3 failed status checks." };
export const done = (name = "clip_00001_.mp4") => ({
  state: "done",
  outputs: [{ filename: name, subfolder: "video", type: "output", url: `/api/media?filename=${name}` }],
});
