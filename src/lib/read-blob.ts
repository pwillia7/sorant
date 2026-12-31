/** The file turned out bigger than its caller takes. Nothing more of it was read. */
export class FileTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`That file is over ${maxBytes / 1024 / 1024} MB.`);
    this.name = "FileTooLargeError";
  }
}

/** The connection broke, or the file ended before the size its server gave. */
export class IncompleteFileError extends Error {
  constructor(cause?: unknown) {
    super("The file stopped coming partway through. Try again.", { cause });
    this.name = "IncompleteFileError";
  }
}

const PART_BYTES = 4 * 1024 * 1024;

/**
 * Read a download into a Blob, holding about the file's own size in memory.
 *
 * `response.blob()` holds it three times over at its peak: the chunks as they
 * came, all of them joined, and the Blob's copy. Here they go into the Blob a
 * part at a time, and a Blob made of Blobs copies nothing.
 *
 * It stops at `maxBytes` whatever size the server declared, or if it declared
 * none, so a wrong header cannot fill the function's memory.
 */
export async function readBlob(
  body: ReadableStream<Uint8Array> | null,
  headers: Pick<Headers, "get" | "has">,
  { maxBytes, type = headers.get("content-type") ?? "" }: { maxBytes: number; type?: string },
): Promise<Blob> {
  const parts: Blob[] = [];
  const part = new Uint8Array(PART_BYTES);
  let filled = 0;
  let size = 0;

  const reader = body?.getReader();
  const next = async () => {
    try {
      return (await reader?.read())?.value;
    } catch (cause) {
      throw new IncompleteFileError(cause);
    }
  };
  for (let chunk = await next(); chunk; chunk = await next()) {
    size += chunk.length;
    if (size > maxBytes) {
      await reader?.cancel().catch(() => undefined);
      throw new FileTooLargeError(maxBytes);
    }
    for (let from = 0; from < chunk.length; ) {
      const piece = chunk.subarray(from, from + PART_BYTES - filled);
      part.set(piece, filled);
      filled += piece.length;
      from += piece.length;
      if (filled === PART_BYTES) {
        parts.push(new Blob([part]));
        filled = 0;
      }
    }
  }
  if (filled > 0) parts.push(new Blob([part.subarray(0, filled)]));

  // The length of a compressed answer is not the file's.
  const declared = headers.has("content-encoding") ? 0 : Number(headers.get("content-length") ?? 0);
  if (declared > 0 && size < declared) throw new IncompleteFileError();
  return new Blob(parts, { type });
}
