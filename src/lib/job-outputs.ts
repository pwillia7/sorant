import type { Job, JobOutput } from "@/lib/jobs";

/** What a finished run saved, for the runs made from it: joins, upscales and the next part of a chain. */

const VIDEO = /\.(mp4|webm|mov|mkv)$/i;
const SOUND = /\.(flac|wav|mp3)$/i;

/**
 * An upscale's copy of a clip with its sound. VHS writes a silent file and an
 * "-audio" one beside it.
 */
const SOUNDTRACKED = /^(.+_\d{5,})-audio(\.[a-z0-9]+)$/i;

/**
 * Not a preview of what the run read: one that loads clips reports each
 * loader's input too. See collectOutputs.
 */
const saved = (job: Job | undefined, name: RegExp): JobOutput | undefined =>
  job?.phase === "done"
    ? job.outputs.find((file) => (file.type || "output") === "output" && name.test(file.filename))
    : undefined;

/** The video a finished run saved. */
export const savedVideo = (job: Job | undefined) => saved(job, VIDEO);

/** The same, but the copy with its sound where there are two: ConcatenateVideo refuses a mix. */
export const savedVideoWithSound = (job: Job | undefined) => saved(job, SOUNDTRACKED) ?? savedVideo(job);

/** The sound file a finished run saved. */
export const savedSound = (job: Job | undefined) => saved(job, SOUND);

/** The silent copy beside one with sound; any other file as it is. */
export const silentCopy = (file: JobOutput): JobOutput => ({
  ...file,
  filename: file.filename.replace(SOUNDTRACKED, "$1$2"),
});

/** A saved file as LoadVideo, LoadAudio and LoadImage name one in another of ComfyUI's folders. */
export const loaderName = (file: Pick<JobOutput, "filename" | "subfolder" | "type">): string =>
  `${file.subfolder ? `${file.subfolder}/${file.filename}` : file.filename} [${file.type || "output"}]`;

/** How long ComfyUI measured a file to be, where it kept that. */
export const measuredSeconds = (file: JobOutput | undefined): number | undefined => {
  const seconds = file?.metadata?.duration;
  return typeof seconds === "number" && seconds > 0 ? seconds : undefined;
};
