"use client";

/** Browser-side wrapper around this app's own API. Never talks to ComfyUI. */

import { NOT_QUEUED_HEADER } from "@/lib/not-queued";

const TOKEN_KEY = "video-studio-token";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly field?: string,
    readonly detail?: unknown,
    /** The run this was the answer to is known not to have been queued. */
    readonly notQueued = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Session storage, not local: the token dies with the tab. */
export function getToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private browsing with storage disabled — the token just will not persist.
  }
}

export async function api<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (token) headers.set("x-app-token", token);

  // Only JSON bodies get a JSON content-type. FormData must be left alone: the
  // browser generates a `multipart/form-data; boundary=...` header itself, and
  // overwriting it strips the boundary so the server can parse nothing back out.
  const bodyIsFormData =
    typeof FormData !== "undefined" && init.body instanceof FormData;

  if (init.body && !bodyIsFormData && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, { ...init, headers });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      field?: string;
      detail?: unknown;
    };
    throw new ApiError(
      body.error ?? `Request failed with ${response.status}.`,
      response.status,
      body.field,
      body.detail,
      response.headers.has(NOT_QUEUED_HEADER),
    );
  }

  return (await response.json()) as T;
}

/**
 * Stop a run that is not a job: a picture tool's, or a search's. Says why when
 * it may still be going. "nothing" is ComfyUI having none to stop, most often
 * because it has just finished, so its status is the thing to go by.
 */
export async function stopRun(promptId: string): Promise<"stopped" | "nothing" | { error: string }> {
  try {
    const { cancelled } = await api<{ cancelled: boolean }>("/api/cancel", {
      method: "POST",
      body: JSON.stringify({ promptId }),
      signal: AbortSignal.timeout(35_000),
    });
    return cancelled ? "stopped" : "nothing";
  } catch (cause) {
    const why = cause instanceof ApiError ? cause.message : "The server did not answer.";
    return { error: `Could not cancel it, so it is still being followed: ${why}` };
  }
}

/** Attach the token to a media URL, since <video src> cannot send headers. */
export function withToken(url: string): string {
  const token = getToken();
  if (!token) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}
