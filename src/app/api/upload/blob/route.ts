import { del, get, list } from "@vercel/blob";
import { storedClipName } from "@/lib/audio-track";
import { unauthorized } from "@/lib/auth";
import { ComfyError, inputFileRef, uploadInputFile } from "@/lib/comfy";
import { errorResponse } from "@/lib/errors";
import { ParamError } from "@/lib/params";
import { FileTooLargeError, IncompleteFileError, readBlob } from "@/lib/read-blob";
import {
  BLOB_UPLOAD_PREFIX,
  LARGE_UPLOAD_MAX_BYTES,
} from "@/lib/upload-limits";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const ACCEPTED = /^(image|video|audio)\//;

/**
 * An upload left in the store longer than this was never claimed — the tab
 * closed mid-way, say — and is removed by the next claim. Long past any token's
 * lifetime, so nothing still uploading is touched.
 */
const ABANDONED_AFTER_MS = 2 * 60 * 60 * 1000;

/** How many pages of 100 a sweep looks through. */
const SWEEP_PAGES = 5;

/**
 * Claims a file the browser has just uploaded to the Blob store: copies it into
 * ComfyUI's input directory, returns the reference a loader node needs — the
 * same answer /api/upload gives for a small file — and deletes it from the
 * store whether or not the copy succeeded. Blob is only ever the way past
 * Vercel's request-size cap, never where a file is kept.
 *
 * The copy runs function to ComfyUI, so the bytes never go back through the
 * browser. See /api/upload/token for how they got here.
 */
export async function POST(request: Request) {
  const denied = unauthorized(request);
  if (denied) return denied;

  let pathname: string | undefined;
  let stored: string | undefined;
  let unread: ReadableStream<Uint8Array> | undefined;
  try {
    const body = (await request.json()) as { pathname?: string; name?: string };
    pathname = body.pathname?.trim();

    if (
      !pathname ||
      !pathname.startsWith(BLOB_UPLOAD_PREFIX) ||
      pathname.includes("..")
    ) {
      pathname = undefined;
      throw new ParamError("That is not an upload this app made.", "file");
    }

    // get() puts the pathname into the store's URL as it is, so a name with a
    // "#", "?" or "%" in it — "clip #2.mp4" — asked for a different file, or
    // none, and the upload looked expired. Each segment is encoded first.
    const blob = await get(encodedPath(pathname), {
      access: "private",
      useCache: false,
    });
    if (blob) stored = blob.blob.url;
    if (!blob || blob.statusCode !== 200) {
      throw new ParamError(
        "The upload was not found — it may have expired. Try again.",
        "file",
      );
    }
    unread = blob.stream;

    const contentType = blob.blob.contentType ?? "";
    if (!ACCEPTED.test(contentType)) {
      throw new ParamError(
        `${contentType || "That file"} is not an image, a video or a track.`,
        "file",
      );
    }
    if (blob.blob.size > LARGE_UPLOAD_MAX_BYTES) {
      throw new ParamError(
        `That file is ${(blob.blob.size / 1024 / 1024).toFixed(0)} MB; the limit is ${LARGE_UPLOAD_MAX_BYTES / 1024 / 1024} MB.`,
        "file",
      );
    }

    unread = undefined;
    const typed = await readBlob(blob.stream, blob.headers, { maxBytes: LARGE_UPLOAD_MAX_BYTES, type: contentType });
    const safeName =
      (body.name || pathname.slice(BLOB_UPLOAD_PREFIX.length))
        .split(/[\\/]/)
        .pop() || "upload";
    // A clip with no soundtrack is marked as such. See storedClipName.
    const uploaded = await uploadInputFile(
      typed,
      await storedClipName(typed, safeName),
    );

    return Response.json({
      ref: inputFileRef(uploaded),
      name: uploaded.name,
      subfolder: uploaded.subfolder,
      type: uploaded.type,
    });
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      return errorResponse(new ParamError(`That file is over the ${LARGE_UPLOAD_MAX_BYTES / 1024 / 1024} MB limit.`, "file"));
    }
    return errorResponse(error instanceof IncompleteFileError ? new ComfyError(error.message, 502) : error);
  } finally {
    // Turned away before it was read: let go of the download.
    await unread?.cancel().catch(() => undefined);
    // Best effort, and never the reason a claim fails: the copy is what
    // mattered. Anything this misses is swept by a later claim.
    const target = stored ?? pathname;
    await Promise.allSettled([target ? del(target) : undefined, sweepAbandoned()]);
  }
}

/** A store pathname as it has to appear in the store's URL. */
function encodedPath(pathname: string): string {
  return pathname.split("/").map(encodeURIComponent).join("/");
}

/** Deletes uploads nobody claimed. See ABANDONED_AFTER_MS. */
async function sweepAbandoned(): Promise<void> {
  const cutoff = Date.now() - ABANDONED_AFTER_MS;
  let cursor: string | undefined;
  // In name order, not by age, so an old one can be behind a page of new ones.
  for (let page = 0; page < SWEEP_PAGES; page += 1) {
    const found = await list({ prefix: BLOB_UPLOAD_PREFIX, limit: 100, cursor });
    const stale = found.blobs
      .filter((blob) => new Date(blob.uploadedAt).getTime() < cutoff)
      .map((blob) => blob.url);
    if (stale.length > 0) await del(stale);
    if (!found.hasMore || !found.cursor) return;
    cursor = found.cursor;
  }
}
