"use client";

import type { StatusPayload } from "@/app/api/status/route";
import { api } from "@/lib/client";
import { MAX_STATUS_IDS } from "@/lib/status-limit";

/** Longer than the route is allowed to run, so this only ends a request that is truly stuck. */
const ASK_TIMEOUT_MS = 35_000;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let from = 0; from < items.length; from += size) chunks.push(items.slice(from, from + size));
  return chunks;
}

export interface StatusAnswers {
  /**
   * What ComfyUI said, by prompt id. An id with no key was not answered, which
   * is not the same as a state of "unknown": that one ComfyUI looked for and
   * does not have.
   */
  statuses: Record<string, StatusPayload>;
  /** Why the last request that failed did, when any did. */
  cause?: unknown;
}

/**
 * Ask about any number of runs, as many requests as that takes. A request that
 * fails costs only the ids in it; the rest keep their answers.
 */
export async function askStatuses(promptIds: readonly string[]): Promise<StatusAnswers> {
  const answers = await Promise.allSettled(
    chunk([...new Set(promptIds)], MAX_STATUS_IDS).map((ids) =>
      api<{ statuses: Record<string, StatusPayload> }>(
        `/api/status?promptIds=${encodeURIComponent(ids.join(","))}`,
        { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) },
      ),
    ),
  );
  const result: StatusAnswers = { statuses: {} };
  for (const answer of answers) {
    if (answer.status === "fulfilled") Object.assign(result.statuses, answer.value.statuses);
    else result.cause = answer.reason;
  }
  return result;
}
