import { getQueue, restartComfy } from "@/lib/comfy";
import { comfyConfigured } from "@/lib/env";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The nightly restart, run by Vercel's scheduler every hour (vercel.json). It
 * does nothing unless the install asks for it:
 *
 * - `CRON_SECRET` — Vercel sends it as a bearer token; nothing else can.
 * - `NIGHTLY_RESTART_HOUR` — the hour, 0–23, to restart in.
 * - `NIGHTLY_RESTART_TIMEZONE` — whose hour that is (IANA, default UTC).
 *
 * And then only when ComfyUI is idle. A day of runs grows its RAM to over
 * 30 GB, which slowed bf16 weight streaming to a crawl; a restart a night
 * keeps it where it starts. An hourly schedule with the hour in the
 * environment, rather than a fixed time in vercel.json, because every install
 * deploys this same file and nobody's night is at the same UTC hour.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  const hour = Number(process.env.NIGHTLY_RESTART_HOUR);
  if (!process.env.NIGHTLY_RESTART_HOUR?.trim() || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    return Response.json({ restarted: false, reason: "NIGHTLY_RESTART_HOUR is not set" });
  }
  const timeZone = process.env.NIGHTLY_RESTART_TIMEZONE?.trim() || "UTC";
  let now: number;
  try {
    now = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone }).format(new Date()));
  } catch {
    return Response.json({ restarted: false, reason: `${timeZone} is not a time zone` }, { status: 500 });
  }
  if (now !== hour) {
    return Response.json({ restarted: false, reason: `It is ${now}:00 in ${timeZone}, not ${hour}:00` });
  }
  if (!comfyConfigured()) {
    return Response.json({ restarted: false, reason: "COMFY_URL is not set" });
  }

  try {
    const queue = await getQueue();
    const busy = (queue.queue_running?.length ?? 0) + (queue.queue_pending?.length ?? 0);
    if (busy > 0) {
      return Response.json({ restarted: false, reason: "ComfyUI is busy; trying again tomorrow" });
    }
    await restartComfy();
    return Response.json({ restarted: true });
  } catch (error) {
    // Offline or refused: tomorrow, then. Reported, not thrown, so the
    // schedule's history reads as a skipped night rather than a broken job.
    return Response.json({ restarted: false, reason: error instanceof Error ? error.message : String(error) });
  }
}
