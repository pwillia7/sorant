# The workflows

[← Back to the README](../README.md)

What each workflow does, what it reads, and the hand-offs between them. Start
with the overview table, then jump to the one you are using.

## Contents

- [Overview](#overview)
- [Image to video](#image-to-video)
- [Remix](#remix)
- [Character swap](#character-swap)
- [Voice swap](#voice-swap)
- [Extend](#extend)
- [Text to Image](#text-to-image)
- [Music video](#music-video)
- [Multi-scene video](#multi-scene-video)
- [Create video, from a finished track](#create-video-from-a-finished-track)
- [A voice, as a reference of its own](#a-voice-as-a-reference-of-its-own)
- [One voice, one speaker](#one-voice-one-speaker)
- [A clip as a reference](#a-clip-as-a-reference)
- [How the hand-offs are wired](#how-the-hand-offs-are-wired)
- [Audio](#audio)
- [Music](#music)
  - [Length is a target, and the sampler decides the rest](#length-is-a-target-and-the-sampler-decides-the-rest)
  - [The two guidance scales](#the-two-guidance-scales)
- [Upscale](#upscale)
  - [SeedVR2](#seedvr2)
- [Edit image](#edit-image)

## Overview

Six target **MiniMax H3** and produce a video with a generated audio track.
Text to Image and Picture character swap run **MiniMax H3 Image**, the still
model. They share sampling, timing and encoding controls via
`minimax-common.ts`; what the directors are told is in `minimax-directors.ts`.

| Workflow | Output size comes from |
| --- | --- |
| `minimax-h3` — text to video | Aspect ratio + megapixels (`ResolutionSelector`) |
| `minimax-h3-image` — text to image | Aspect ratio + megapixels, 4 MP by default and up to 16 |
| `minimax-h3-image-swap` — picture character swap | The picture's own shape, at 1 MP by default |
| `minimax-h3-i2v` — image to video | The uploaded image, rescaled by `ImageScaleToTotalPixels` |
| `minimax-h3-ref` — reference to video | Aspect ratio + megapixels (`ResolutionSelector`) |
| `minimax-h3-ref2v` — remix | The source clip's frames, measured by `GetImageSizeAndCount` — length included |
| `minimax-h3-extend` — extend | The source clip's **last frame**, measured by `GetImageSize` (whichever seam the run takes) |
| `music-video` — music video | Aspect ratio, applied to every scene; each scene is a `minimax-h3-ref` run |
| `multi-scene` — multi-scene video | Aspect ratio, applied to every scene; each scene is a `minimax-h3-ref` run, or `minimax-h3` when it has no pictures and no voices, or `minimax-h3-extend` when it carries on from the scene before |
| `upscale` — upscale | The **Output size** control, applied to the clip's short side |
| `image-edit` — the Edit button | The picture's own shape, at 1 MP |
| `voice-swap` — voice swap | The clip's own picture, untouched; or a sound file out for a sound file in |

`minimax-music3` is a different model family and produces no picture at all —
see [Music](#music). `voice-swap` runs no generative video model either: it
changes only the sound, through the Sorant voice node pack — see
[Voice swap](#voice-swap). It shares the director
machinery and nothing else, and none of the switches below apply to it.


## Image to video

`LoadImage` takes a *filename*, not image data, so the file has to exist in
ComfyUI's input directory before the prompt is queued. `POST /api/upload`
relays a browser upload to ComfyUI's `/upload/image` and returns the reference
that `LoadImage` needs. The upload happens as soon as a file is chosen, so a
rejected image surfaces immediately rather than failing a generation you have
already committed to.

Two constraints govern the upload path:

- **`api()` must not set a Content-Type on FormData.** The browser generates
  `multipart/form-data; boundary=...` itself, and overwriting that header strips
  the boundary, so the server parses an empty form and reports "No image was
  included in the upload." This bit once — the shared client helper was setting
  `application/json` on every request that had a body.
- **Vercel caps function request bodies at 4.5 MB** (`413
  FUNCTION_PAYLOAD_TOO_LARGE`), enforced before the handler runs. The client
  downscales anything over 4 MB in a canvas and re-encodes as JPEG rather than
  letting it fail. Nothing is lost: `ImageScaleToTotalPixels` rescales to about
  1 MP server-side anyway, and alpha is meaningless for a video's first frame.

One thing about that graph is easy to get wrong: **`image_megapixels` is the
real resolution control**, because width and height come from `GetImageSize`
reading the rescaled upload rather than from any size picker. There is no
`ResolutionSelector` in this graph at all — an earlier export carried an
orphaned one, and the current export drops it.

## Remix

`minimax-h3-ref2v` takes a clip and rebuilds it. Everything the graph needs is
derived from that one input:

- `VHS_LoadVideo` (154) reads it at 24 fps. Its frames and its soundtrack become
  `ref_videos.ref_video_0` and `ref_video_audios.ref_video_audio_0`, and that
  pair is the **only** visual input the sampler gets.
- `VHS_SelectEveryNthImage` (155) takes every nth frame for the prompt director
  and nowhere else — so the rewrite can see the clip it is editing instead of
  working blind from a filename — at a stride `ComfyMathExpression` (157) works
  out from the frame count the loader reports.
- `GetImageSizeAndCount` (163) measures the clip's own frames — not the
  five-frame sample — and supplies all three dimensions of the output: width,
  height, and length as a frame count. A remix comes back the same shape and
  the same length as what went in, so this graph has neither a
  `ResolutionSelector` nor a duration node, and no frame-count expression to
  derive one from.

An earlier version also wired those five frames into `ref_images.ref_image_0..4`
on the reference node, handing the model the same footage twice — once as a
video reference and again as five stills to reconcile with it. That graph was
kept under `archive/` for a while and is now only in the history: see
`src/lib/workflows/archive/minimax-h3-remix-frame-refs.ts` at commit `16ee0de`.

**The clip is the only input the form offers.** There are no image, audio, size
or duration controls, and that is the point rather than an omission: every one
of those is a consequence of the clip, so a picker would imply a choice that
does not exist. What stays editable is what the clip cannot decide: the prompt
and the sampling settings.

**Words in the clip** is the one addition, and it is not a second input to the
graph — it writes nothing the clip does not already fill. The clip's audio is a
recording H3 is being asked to work over, and nothing on this side can hear it:
the director is shown five frames and no sound, and the model regenerates a
soundtrack from a description that never contained the words. `REMIX_DIRECTOR`
handles that honestly, by telling the director to carry the speech over *without
quoting it* and to write `[unclear]` rather than guess — which preserves nothing
at the point where the soundtrack is re-rendered. Typing the words out is what
removes the premise. They go into the prompt and into the director's brief
through `wordsBlocks`, exactly as Reference to Video's attached track does, and
the block for a clip carries an extra paragraph naming the rule it lifts: the
words may now be quoted, `[unclear]` no longer applies to anything typed, and
speaker IDs still follow this director's own rule — a person producing the voice
gets one, a lyric inside reused music is `<Audio 1>` being audible and gets
none.

A clip can arrive two ways — the Remix button, or an upload. Uploads are held
to **768×1344, 20 seconds and 4 MB** (`video-upload.tsx`). The size and length
limits matter more here than the file-size one: the remix is generated at the
source's own dimensions and for as many frames as it has, so an oversized clip
does not merely upload slowly, it asks the model for a canvas it was never
built for. Both are checked in the browser before the upload starts, because
reading them needs a decoder and the browser already has one — and because
there is no point sending a file that was never going to work.

**Remix** on a finished generation is the quickest way in. It selects this
workflow, loads the clip, carries the prompt it was made with across, and
stops — nothing is submitted, because the point is to edit before running.
Which settings travel is the `carry` list on the workflow's own `clipTarget`;
the seed deliberately does not, since reusing it would pin the new take to the
old one's noise.

The copy is the part that needs a route of its own. ComfyUI writes what a
workflow produces to its **output** directory and only lets loader nodes read
from its **input** directory, and nothing in its HTTP API moves a file between
the two. So `POST /api/remix` fetches the clip through `/view` and posts it
back to `/upload/image` — which is the upload endpoint for any media, there is
no `/upload/video`. That runs server-side rather than round-tripping through
the browser: a generated clip is comfortably past the 4.5 MB body cap, and the
bytes would otherwise cross the user's connection twice for no reason. Extend
uses the same route: the two differ in what they do with a clip, not in how it
reaches ComfyUI's input directory.

**A long remix in continuous parts hands on the latent tail alone.** Each part
loads its own stretch of the source clip and never reads the take before it, so
the page asks for `tailOnly` and the take stays where it is: about 2 MB a part
rather than the whole video twice over. The two files are named after the run
that made them (`tail_<prompt id>`), not its clip, because ComfyUI reuses clip
names once its output folder is cleared. A run with no tail — ComfyUI restarted
and forgot it — answers null, and the next part runs without the held frames. A
tail that is there but could not be copied is an error, which pauses the chain
for Resume rather than leaving a visible join.

## Character swap

`minimax-h3-swap` replaces one person in a clip with the character in a
picture, using akatz-ai's
[Character Swap LoRA](https://huggingface.co/akatz-ai/MiniMax-H3-Character-Swap-LoRA)
(v1.5), run the way its author runs it: through the
[H3 Relay 2.0](https://github.com/akatz-ai/h3-relay) node pack, pinned at
`e2a7665` (v2.0.1). The graph follows Relay's toolkit
`H3-Character-Swap.api.json` node for node; it is this app's own file, and
none of Relay's code is copied into it.

It is a workflow rather than an entry in the content-LoRA list because it
needs a source video and a mask. On any other graph it would have nothing to
swap.

### How it works

- **SAM finds the person.** *Who to replace* is turned into a short noun
  phrase (`samSubject`) and given to SAM 3.1 on the first frame, with a
  `:32` count: core's SAM3 text encoder returns only the single most
  confident match without one, so the rule had nothing to choose between.
  *If several match* picks the largest, leftmost or rightmost detection
  (`H3RelaySelectMask`). Tracking and Recover Masks get the bare phrase
  (`subject_one`) — with the count, Recover Masks re-detected a crowd on every
  lost frame, about 4.5 s each. SAM then tracks that one person through the clip,
  Relay refills any frame where the track drops (`H3RelayRecoverMasks`), and
  grows the mask by *Mask margin* (64 px by default). The edit is confined to
  the mask: the rest of each frame comes from the source latent
  (`H3RelayApplyEditMask`).
- **Or everyone.** *Everyone it matches* (`pickEveryone`) passes every
  first-frame detection to the tracker as its own object, lifts the object
  cap and leaves detection on, so people who walk in are added; Track To Mask
  joins them into one mask and the instruction says "every …". Points, boxes
  and carried masks are ignored — a chained segment re-detects from the text
  — and lost frames are always left as they are. Limits: everyone becomes
  the one character; tracking cost grows with the number of people (a 20 s
  crowd check took 8 minutes against seconds for one person); and core's
  tracker never drops a track and stops detecting at 64, so a long crowded
  stretch with cuts can stop masking newcomers. Untested on a full swap as of
  2026-11-24.
- **Or a box picks them.** *Or draw a box around them* is drawn on the clip's
  first frame (`BoxPicker`, a `box` param read by `finalize`). It is kept as
  fractions of that frame with the frame's size (subject-box.ts), and
  `swapFrameSize` turns it into the run's pixels by Relay's own
  `canvas_dimensions` and ComfyUI's ImageScaleToTotalPixels — SAM3_Detect
  divides a box by the size of the image it is given. With a box, the text
  conditioning is taken off the detector, so SAM segments whoever is in the
  box (`bboxes`, its SAM-decoder path), and Select Person takes that mask by
  index. The rule still decides on a frame where the track drops: Recover
  Masks reads it from its own `recover_select` node, since an index means
  nothing on a frame detected afresh.
- **Tuning, in the Prompt group's advanced controls.** *If SAM loses them*
  (`recover_empty_frames`): *Find them again* re-detects that frame alone by
  the rule, with no memory of where they were — at a cut to a shot without
  them, that swaps whoever matches there instead (seen on the test clip: 92
  frames of the wrong man after a cut-away). *Leave those frames as they are*
  turns the re-detection off and grows the mask with core `GrowMask` in place
  of `H3RelayExpandMask` (`leaveLostFrames`), because Relay's node refuses a
  timeline with an empty frame; downstream an empty frame is an edit mask of
  zeros, so the source latent, the clip's own footage, is kept there. SAM
  Video Track still re-detects by the description each frame, so the person
  is picked up again when the shot returns. GrowMask grows by a repeated 3×3
  step (an octagon, not Relay's circle), on the CPU. A segment whose saved
  mask is empty (the hand-off frame fell in such a stretch) is not tracked
  from it: the page checks the PNG and lets the rule pick instead
  (`carriesNoOne`). *Stop with an error* lets `H3RelayExpandMask` fail the run
  naming the frames. *Match threshold* is SAM3_Detect's `threshold` on the
  first frame (0.35 by default): lower finds a small or half-hidden person and
  more false matches, higher ignores weak ones. Recover Masks keeps its own
  0.35, which its node does not expose.
- **The clip is made in windows that continue.** `H3RelayWindowPlan` plans
  windows on H3's 17k+5 grid. From the second window on, each carries the last
  18 frames of what was already made as its history (`H3RelayApplyHistory`),
  so it carries on rather than starting over. One native StartLoop/EndLoop
  runs every window inside a single ComfyUI job, and `H3RelayFinishWindows`
  checks the windows cover the source exactly before the video is saved.
- **Windows are 124 frames (5.2 s)**, the author's tested length. Relay takes
  any 17k+5 window up to 362 frames (15 s); 10 and 15 s windows were built as
  a choice and left out untested, because the 5 s result was clean and the
  longer windows need far more memory than 24 GB at 1 MP. The sampler's
  activation reserve (`H3RelaySamplingMemory`) is scaled from the author's
  measured 17 GiB at 124 frames and 1 MP by the frame size (`activationGib`).
- **Frame size** is the usual 0.1–1 MP slider (default 1 MP, as tested).
  Prepare Source only has two pixel budgets, 0.5 MP (`480`) and 1 MP (`768`),
  so it prepares at the smallest budget that covers the slider, and
  `ImageScaleToTotalPixels` (32-pixel steps, which Relay's masks need) scales
  its frames to the slider before SAM and H3 see them. At exactly 0.5 or 1 MP,
  finalize removes the scale.
- **The recipe is the author's, not the app's Turbo switch.** The FL2V Turbo
  8-step LoRA at 1.0 under the swap LoRA at 1.0, 8 steps of `er_sde`/`normal`,
  CFG 1, sigma shift 12/3, Comfy Kitchen attention. The workflow declares no
  `turbo` and no patches.
- **It stays on the int8 base**, `minimax_h3_ref2va_pruned_int8_convrot`, which
  is what the LoRA was trained on.
- **There is no prompt director.** The prompt is the LoRA card's example
  instruction, filled from *Who to replace* and *Describe the character*
  (`swapPrompt`).
- **Sound.** The result carries the clip's own soundtrack, trimmed to the
  delivered frames. With *Keep the clip's sound* off, each window's H3 audio
  is decoded and appended instead. A clip with no sound is given silence as
  its audio reference.
- **Up to 6 s, one run.** About one window, in a single ComfyUI job. A
  longer single run would hold the whole prepared clip, its masks and every
  finished frame in the box's RAM until the end: a minute at 1 MP failed in
  `H3RelayExpandMask` asking for 17 GB more than a 64 GB machine had left
  (2026-11-06), and a clip under 20 s at 1 MP failed 16 minutes in when
  Windows ran out of commit (2026-11-21). A chain holds one window at a time,
  and a failed segment is resumed rather than the whole run redone.
- **Over 6 s, a chain of runs** (`CHAIN_OVER_SECONDS`, use-long-swap.ts),
  like a music video's scenes. The clip is cut into segments
  (`chainSegments`): the first delivers 124 frames, every later one 123. Each
  is one run on Relay's `segment` schedule. Its source is its stretch of the
  clip plus the 18 frames before it (`Video Slice` ahead of Prepare Source,
  which is capped to exactly that many frames), and its history is the last
  18 frames of the previous segment's saved video (`LoadVideo` of the
  `[output]` file, `GetVideoComponents`, `ImageFromBatch` at −18) wired into
  the plan, the window inputs and the append. So each segment carries on from
  the one before exactly as the windows inside one run do, and Relay drops
  the history again when it finishes. The page sends the next segment when it
  sees the last one finish, so the chain moves while the tab is open and
  waits while it is closed; Stop and Resume are on the panel. The finished
  segments are joined by `multi-scene-stitch`, each with its own stretch of
  the clip's sound. A chained swap always keeps the clip's sound: H3's own
  audio would need the history's generated audio, which a saved segment
  does not keep.
- **Split at camera cuts** (`split_shots`, on by default, read by the page
  only). Before anything is sent, the panel finds the clip's cuts in the
  browser (scene-cuts.ts, `ShotPlanner`): a hidden `<video>` of the clip in
  ComfyUI's input folder, seeked on the 24 fps grid and drawn at 64×36. A
  coarse pass compares frames 8 apart; where they differ enough, bisection
  finds the new shot's first frame, which is kept only if it differs from the
  frame before it the way a cut does. The measure is the larger of a colour
  histogram distance and a blended block-brightness one (`frameDistance`).
  Tuned on a 45 s film scene with 12 cuts: within a shot, frames 8 apart
  differed by at most 0.08 and neighbours by 0.03; across a cut, 0.16 and
  0.17 at least; the thresholds are 0.12 and 0.1. A 45 s clip takes about
  175 seeks, ~10 s. Fades and dissolves are not found. Shots under 1 s are
  folded into the one before (`tidyCuts`). The panel then lists the shots
  with their first frames: each can follow the form's rule, another rule, a
  box drawn on its own first frame, or no one (**leave it as it is**); a
  wrong cut can be undone (**Not a cut**) and a missed one added by time.
  **Start the swap** cuts each shot into segments as `chainSegments` cuts a
  clip (`shotSegments`), its first marked `cut`: that one starts fresh, with
  no history and no carried mask, since both would show another shot. A
  shot's last segment is never under 24 frames: it takes frames from the one
  before it, so no window exceeds 124. A shot left as it is is sent as
  pass-throughs (`passedThrough`, with `shotChoices[i].original`), the clip's
  own footage. A clip of 2–6 s goes through the planner too, and with no
  cuts in it is sent as the one ordinary run it would have been.
- **Up to 8 minutes** (`MAX_SWAP_SECONDS`). One `ConcatenateVideo` takes
  at most 100 clips, so a join of more is made of groups of 100 joined again
  (`wireJoin`). That is still one remux, since a nested join hands over its
  files. A clip split at many camera cuts can pass 100 segments. Past a minute the clip
  control warns about the wait (`warnOverSeconds`, `longClipWarning`) rather
  than refusing: about 13 minutes per 5-second segment at 1 MP on a 3090. The
  100 MB upload limit still applies. Clips up to 1080×1920 are taken, since
  Prepare Source scales them down.
- **The estimate** is one window's times the windows (`slicedBy` on the
  measured clip length; slices.ts plans the same 124-frame windows).
- **The same person in every segment.** Each segment is its own run, and
  left to the rule a segment would pick again on its own first frame — and
  follow whoever is biggest *there*. So every segment but the last saves the
  person's mask (`saveMaskForNext`: MaskToImage, ImageFromBatch, SaveImage
  into `swap_mask/`) on two frames: the one the next segment's source starts
  on when it carries on (18 frames before this one's end, the same source
  frame), and its own last frame, one before where a fresh start begins. The
  next segment loads it (`subject_mask`, LoadImage of the `[output]` file,
  ImageToMask) as SAM Video Track's `initial_mask`, so it starts from the
  person exactly as tracked rather than picking. The form's box is drawn on
  the clip's first frame and so applies to the first segment only; a segment
  after one that passed through as the clip's own footage has no mask to
  carry and picks by the rule. The first segment of a shot after a cut takes
  its shot's own choice instead (`shotChoices`); its Redo offers **As
  planned** in place of carrying on.
- **Redoing a segment.** Each finished segment on the panel has **Redo**,
  which opens a choice of who it follows: the same person as the segment
  before (its carried mask, the default), the biggest, leftmost or rightmost,
  everyone, or a box drawn on the frame that segment's run starts from. The redo
  reaches to the next segment that starts at a cut or a fresh start
  (`shotEndOf`): **Redo segments N–M** swaps them again with a new seed, each
  carrying on from the one before, so no segment left alone carries on from
  frames that are gone and no join shows a jump. When the next segment
  already starts fresh, that is just **Redo segment N**. **Only segment N**
  is offered beside it, cheaper, for when a jump at the next join is
  acceptable. The choice is kept per segment
  (`choices`) and applies to the first redone segment only. A redo sets the
  segment's earlier takes aside (`redoneAt`, with its seed in `seeds`), so
  the chain sees it as waiting and sends it, and the swap is joined again
  once every segment is done. A redone segment that had passed through as the
  clip's own footage is tried as a swap again. Redo waits while a segment, a
  join or an upscale is in flight. A redone segment needs its own
  upscale again; the panel then offers the ones remaining.
- **Upscaling a chained swap** works as a music video's does: once it is
  joined, the panel offers **Upscale the video** at 1080 px or 4K and 24 or
  48 fps with RTX Video. Each segment goes through [Upscale](#upscale) on its
  own — a swap runs to eight minutes, and a failed
  segment then costs only its own upscale — and once they are all done the
  upscaled segments are joined by the same `multi-scene-stitch`, reading each
  upscale's file with sound, into a second video beside the first. The
  upscales are found by their history tags (`part: "upscale"`), each tied to
  the take it was made from by `derivedFrom`, so a segment swapped again
  needs its own upscale again. A size no bigger than the segments already are
  is not offered. A swap of 6 s or less is one run, and its result's own
  Upscale button does the same.

It needs, on the ComfyUI machine: the H3 Relay pack, SAM 3.1
(`checkpoints/sam3.1_multiplex_fp16.safetensors`) and the FL2V Turbo LoRA
(`loras/minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors`).

### Tests

On the 3090 at its 300 W cap (2026-11-06), the first 12 s of a one-person
selfie video (854×478, black and white), the character a colour photo, seed
4242:

- **5 s windows, 1 MP:** 3 windows, 2314 s. 288 frames at 1344×736, exactly
  12.0 s, with the source's sound. The face, cap and camo held the whole way,
  the performance (head turns, expressions, speech) followed the source, and
  no join was visible.
- **0.75 MP Frame size, 5 s of the same clip:** one window, 637 s, 1184×672
  (ImageScaleToTotalPixels lands a little over 0.75 MP on its 32-pixel grid).
  Clean, with the likeness held.
- **Split at camera cuts (2026-11-08):** the last 26.8 s of a film scene
  (640×480, 29.97 fps, 643 frames on the 24 fps grid), driven through the
  app in Chrome. The browser found its 5 shots (cuts at frames 149, 211, 418
  and 510) in a few seconds. Shot 1 by the largest person, shots 2 and 4 left
  as they are, shot 3 (a wide shot with three people) by a box drawn on its
  first frame, shot 5 by the largest: 8 runs, 6 swapped and 2 copied, joined
  in 55 minutes at 0.7 MP. Every shot showed the right result. The box shot
  swapped the man in the box and only him, across both of its segments. The
  shots left alone matched the source. No segment held a frame of the
  neighbouring shot, so the browser's cut frames are the ones ComfyUI reads. A
  box drawn over only half the person and a neighbour's arm gave SAM an empty
  mask, and the shot was copied as it is. Draw the box around the whole
  person.

The previous version (v0.10.0–0.10.1) had no mask and cut long clips into
fresh five-second passes. Its joins were cold restarts, and on a clip with
cuts it put the character into shots without the person, or the picture's own
background.

**Swap** on a finished video hands the clip over through the same
`/api/remix` copy as Remix and Extend. Nothing else is carried across.

## Voice swap

`voice-swap` gives the speech in a clip, or in a sound file, someone else's
voice, copied from a short clip of that voice. The words and their timing are
kept, so the lips on the untouched picture still match. A clip comes back as a
clip with its sound replaced; a sound file comes back as a sound file. It is
also an option on Character swap (**Change the voice too**), and the **Voice**
button on a finished video hands it here.

The nodes are the Sorant voice pack's (`comfyui-sorant-voice`, GPL-3), each of
which runs its models in a worker process of its own so they never share the
card with a video model:

- **Separate Voice** splits the soundtrack into the voice and everything else
  with BS-RoFormer (Viperx, epoch 317), as python-audio-separator runs it. The
  new voice's clip is separated too unless *Clean up the voice clip* is off.
- **Find Speakers** says who talks when, on the separated voice: speech by
  energy; who the speakers are from 1.5 s windows embedded by WeSpeaker's
  English CAM++ (Apache-2.0), k-means with k by silhouette, groups more than
  0.55 alike merged; where each talks from 0.75 s windows scored against each
  speaker's mean voice, plus pitch where theirs differ by 3 semitones or more.
  No pyannote, so no Hugging Face token. On made-up two-person dialogues with
  quick turns: 93% of frames right for a woman and a man, 89% for two men;
  single voices stay one speaker. Shouting can split one voice in two — the
  planner's per-stretch speaker choice fixes that.
- **Find Speakers on a clip also reads the faces** (`video` input, set by
  `voice-speakers` whenever the source is a clip): OpenCV's YuNet finds faces
  on every other frame at 25 fps, 960 wide; faces are followed within each
  shot; LR-ASD (MIT, vendored) scores whose lips move with the voice; SFace
  groups the faces into people across shots. A 1.5 s stretch one face is
  clearly seen saying names that voice; the rest of the speech goes to the
  person whose seen-speaking voice samples it is nearest (top-3 mean ≥ 0.35),
  or to a new speaker (someone off screen). Each speaker seen talking comes
  back with a 72 px face picture, kept in the plan. On a 122 s multi-scene H3
  clip whose voices drift scene to scene, the hand-corrected speaker's speech
  found went from 63% to 83–86%, lines mostly missed from 5 of 13 to 2; about
  30 s more a minute of video (2026-12-06). Audio-only tweaks tried first —
  per-line decisions, larger WeSpeaker ResNets, spectral clustering, seeded
  from the person's own lines — did not beat the voices-only finder.
- **Convert Voice** gives the chosen stretches the new voice. Stretches within
  6 s of each other are converted together with 3 s of the track either side
  as context, then spliced back with 40 ms fades and matched to the original's
  loudness. Everything outside them keeps its own voice. The context is what
  keeps the words: the models read speech through Whisper-style features that
  need speech around a word. v0.33.0 gave each stretch 0.3 s, and a clip whose
  chosen lines were mostly under a second came back garbled; with 3 s, Whisper's
  word error on those lines fell from 15.9% to 8.7% (Seed-VC v1) and 17.4% to
  10.1% (v2). Longer, or the whole track at once, was no better, and Vevo2 fell
  apart on a 70 s pass.
- **Polish the new voice** (`polish` on Convert) cleans up only the converted
  stretches before they go back in: by default Sidon rebuilds them at 48 kHz,
  which took UTMOS from 2.35 to 2.65 (Seed-VC v1) and 2.7 to 3.2 (v2) on the same
  clip, the vocoder's roughness gone, at a little likeness for v1 (0.86 to 0.80).
  Not the causes of garbling, tested: diffusion steps, likeness, fp32, cleaning
  the source voice first, the original voice bleeding into the background (24 dB
  down), and Seed-VC's 44.1 kHz pitch-following model (worse).
- **The voice clip is trimmed first** (`trim_reference` on Convert, on by
  default): its pauses are cut, and a clip with more than 20 s of speech keeps
  the 20 s that sound most like the whole of it. Seed-VC v1 puts the clip and
  the speech it converts in one 30 s working space, so pauses cost room: on a
  shouted two-person argument, Whisper's word error fell from 31% to 21% (worst
  of five seeds 37% to 28%), and with a 42 s phone message as the voice clip
  each run took 14 s instead of 23, at the same likeness.
- **Voice seed** fixes the models' random noise, so a run can be repeated. Over
  five seeds, likeness and word error moved very little from run to run: what
  varies is line by line, with short, shouted or overlapping lines worst.
  Convert can also make several takes of each stretch and keep the one that
  best keeps the words and the voice (`takes`); tested at 3, it cost 2 to 3
  times as long and did not reliably do better, so the app leaves it at 1.
- **Clean Up Voice** repairs the new voice's clip after its music is
  separated off, chosen under *Clean up the voice clip*: **Take out music and
  noise** (the default: ClearerVoice's MossFormer2 SE 48K, a denoising mask that
  never invents a voice), **Repair a phone recording** (that, then Sidon v0.1,
  which rebuilds the voice at 48 kHz from w2v-BERT features), **Take out music
  only**, or **Use it as it is**. Picked in a test on 2026-11-30 of Sidon,
  UniPASE, LavaSR, ClearerVoice and chains, scored by the voice swap each
  produced on simulated phone clips (AMR codec; a noisy, echoey phone mic) and a
  real AMR voice message, both engines, three seeds: the swap's likeness to the
  real person averaged 0.46 after the light clean-up and 0.45 after the repair,
  against 0.40 with none; on the worst clip the repair held 0.42 where the raw
  clip gave 0.10 and every other option fell below 0.33. UniPASE was best with
  Seed-VC (0.48) but turned Vevo2's output into someone else (0.31); LavaSR,
  bandwidth only, did not help.
- **Remix Voice** lays the voice back over the background.
- **Replace Sound** puts the new soundtrack on the clip with the picture's
  packets copied as they are. A clip's sound is read by ComfyUI's own Load
  Audio straight from the video file. Until 2026-12-01 both went through Get
  Video Components and Create Video, which hold every frame as float32 (25 MB a
  frame at 1080p): a 4.5-minute 1968×1080 clip asked for 158 GB and failed
  before a word was heard, in *Find the voices* as well as the swap. Copying
  the picture takes 4 s for that clip and about 450 MB. A picture an MP4 cannot
  carry (ProRes, VP8) is re-encoded to H.264 a frame at a time. It runs in the
  worker, so an FFmpeg abort (see the AAC encoder's assert under Music video)
  fails the node and falls back to MP3, then Opus, instead of taking ComfyUI
  down.

**Three engines**, picked in a listening bake-off on 2026-11-30 (six models,
three clips, Ramsay/Watson sources to Freeman/Watson/Attenborough). The bake-off's listening
favoured Seed-VC v2 and Vevo2; trying all three on real clips afterwards, Seed-VC v1
sounded best, so it is the default:

| Engine | Peak VRAM | 13 s clip | Licence |
| --- | --- | --- | --- |
| Seed-VC v1 (speech model, default) | 1.7 GB | ~13 s | GPL-3, repo archived |
| Seed-VC v2 | 3.0 GB | ~20 s | GPL-3, repo archived |
| Vevo2 (flow matching only) | 6.6 GB | ~35 s | weights CC BY-NC-ND 4.0: non-commercial |

Seed-VC v2's style conversion and Vevo2's AR stage are not used: both
regenerate the timing, which would break lip sync.

**MiniMax H3 as the voice model** (`voice-h3.ts`) regenerates the sound
instead of converting it, the way img2img redraws a picture: each window of the
clip goes through H3 with the picture VAE-encoded and frozen
(`LTXVFreezeLatent`), the clip's own sound encoded as the audio half and left
free, the new voice as `ref_audio_0`, and the sampler started part-way down
the schedule. How far is the *Strength* control (`BasicScheduler`'s denoise),
0.5 by default. ref2va int8, the turbo LoRA at 8 steps, er_sde, at about
0.25 MP: the picture is only there to be looked at.

- Tested on 2026-12-01 against Seed-VC v1 on three 13 s clips
  ([report](https://claude.ai/artifact/6FVWMPqV5G7atiziZ1uqZE)). On a shouted
  two-person argument it beat conversion outright: likeness to the new voice
  0.39 → 0.69 and 26% of the words wrong → none. On clean speech it matched
  Seed-VC's likeness or bettered it. It follows the original's timing less
  closely (loudness-envelope correlation 0.44–0.81 against Seed-VC's
  0.92–0.94): it lines the words up with the faces rather than with the old
  sound. Low strength keeps the voice that fits the face. A woman given a man's
  voice kept her own at 0.35 and 0.5, so raise it for that. At 1.0 it's a dub
  that may write its own lines.
- **It has to be told the words.** With a prompt that had none it came back
  93–100% wrong. So the clip's voice is transcribed once (Transcribe Voice,
  Whisper medium), and Window Words gives each window the words said in it.
  With chosen lines, the chosen words are S1's, in the new voice, and everyone
  else's are S2's in their own, in the order they were said. Giving a window's
  words as one line for everybody put someone else's words into short chosen
  lines. A prompt of the words alone, with no description of the scene, did as
  well as one with it.
- **Windows** (`voice-windows.ts`). H3 makes about 15 s at most. A clip of up
  to one 311-frame window (12.96 s, give or take 4 frames) is one run, rounded
  up onto H3's grid and padded past the end; Splice Sound lays its result over
  the clip's sound inside the chosen lines, with 40 ms fades, and outside them
  the sound is the clip's own.
- **A longer clip is a chain**, one window per run (`voice_window`), sent and
  joined by the page as a long Remix is (`use-clip-chain.ts`, chain kind
  "voice"). Each run holds one window, not the whole clip — one run for a
  long clip kept every window's frames and sound in RAM until the end — a
  failure costs one window and Resume carries on, and the panel shows each
  part. Windows overlap by a second; with a voice plan, a window is cut
  shorter (down to 209 frames) when that puts its overlap in a pause between
  stretches of speech. Only windows with a chosen line in them are sent. Each
  returns its window's new sound alone, and the Voice join (`voice-join`, a
  tool) lays them together with Join Windows, which puts each seam where, in
  the overlap, the two takes differ least and are quietest, crossfaded over
  100 ms. It then splices that over the clip's sound inside the chosen lines
  and puts it on the clip with the picture copied. Cutting at a fixed time had
  put a seam inside words every 13 s, with 80 ms of the old voice in it.
- **Load Window** reads a window by seeking to it and scaling each frame as it
  is converted, to about 0.25 MP. VHS's loader counted frames from the start
  of the clip, decoding every one before the window, and held 1.7 GB of
  512-high frames per window. A window past the clip's end is padded with the
  last frame and silence, so it is always the grid length it asked for.
- **Loudness.** H3's sound comes back louder than it went in: on a 122 s
  clip its windows were 1.6–2.9 times as loud as the original and peaked at
  full scale. Splice Sound and Join Windows (`match_loudness`) bring each
  window to the clip's loudness inside the chosen lines it replaces (or the
  whole window, when they cover under half a second of it), within 12 dB.
- **The clip's own background.** H3 redraws everything in its window, and
  under the lines it drew the background about 18 dB quieter than the clip's
  (−59.9 against −41.6 dB on the 122 s clip), so room tone and music dropped
  out at every line: the background stepped 9.9 dB on average at a line's
  edges, against 4.6 dB in the clip itself. Splice Sound and Join Windows
  (`keep_background`) separate the clip and each window, and lay only H3's
  voice over the clip's own background: 6.1 dB at the edges, the background
  within 0.6 dB of the clip's, and no more of the old voice in the result
  than before. It costs the separations: about 80 s for that clip's join, and
  12 s a part preview.
- **The voice rebuilt.** Once H3's voice is separated, it is rebuilt at studio
  quality inside the lines (`polish: repair`, ClearerVoice then Sidon, the same
  clean-up Seed-VC's lines get), which takes out H3's warble and fizz. On the
  122 s clip it took listener-quality scores (UTMOS) from 2.61 to 3.26, at a
  small cost in likeness (0.47 to 0.41 against the target voice); the words
  came out the same. Tested against light denoising and Resemble Enhance,
  which scored lower. It does nothing for a line H3 got wrong, which is where
  most of the garble on short lines is. It adds about 12 s to that join and
  14 s to a part preview.
- About 75 s a window on a 3090, plus the transcription and the model loads:
  a 70 s clip with lines in all six windows took 13.5 min.
- Clips only: there is no picture in a sound file.

**Who changes.** *Find the voices* runs `voice-speakers` (a tool, not in the
picker): the clip's voice separated, then Find Speakers, whose JSON comes back
as the run's brief. The planner shows each speaker, with the face seen saying
their lines when there is one, and their stretches on a timeline;
ticking a speaker gives all of theirs the new voice, a stretch can be ticked on
its own, moved to another speaker, or added by hand. The plan is kept whole
(`voice.ts`) and refused if it was made on a different clip. With no plan,
every stretch of speech changes. One voice per run: a second speaker is a
second run on the result.

**On a Character swap.** A single run splices the same nodes between Finish
Windows' sound and Create Video. A chained swap never converts its segments:
the clip's sound is converted once by an audio-only Voice swap run
(`audio_only`, tagged `voice` in the project), and both joins lay that under
the segments instead of the clip's own, cut by time as before.

**Weights** download on first use into `models/sorant_voice` (about 8.7 GB for
all three engines and the separator): Plachta/Seed-VC, Plachta/ASTRAL-quantization,
funasr/campplus, Wespeaker/wespeaker-voxceleb-campplus-LM, openai/whisper-small, facebook/hubert-large-ll60k,
nvidia/bigvgan_v2_22khz_80band_256x, RMSnow/Vevo2 (tokenizer, FM and vocoder
only), OpenAI's whisper medium, 1Mohammad/model_bs_roformer, and for the clean-up alibabasglab/MossFormer2_SE_48K (0.2 GB) and sarulab-speech/sidon-v0.1 (1 GB, CUDA TorchScript, so the repair needs an NVIDIA GPU).

## Extend

`minimax-h3-extend` keeps a clip running past where it stopped. Structurally it
is the image-to-video graph with the end of the clip standing in for an upload,
plus a join on the way out. `VHS_LoadVideo` (126) reads the clip at 24 fps,
`GetImageSize` (120) measures its last frame for the output size, and the
prompt director is shown that frame. What the model itself starts from — the
seam — is built one of two ways, chosen per run in `finalize`:

- **From the latents**, when the clip was generated by this app. Every H3 graph
  that makes a video also saves the last 7 video tokens (22 frames, 0.92 s) and
  the matching audio latents of its sampler output, about 2 MB, through
  ComfyUI's `SaveLatent` (`latent-tail.ts`). The Extend button copies both
  files beside the clip as `source_tail`. `LoadLatent` (141, 142) reads them,
  145 pads the video to the new segment's length under a denoise mask that
  keeps those tokens fixed, and 148 freezes the audio the same way. The new
  segment *starts with* the end of the old one, sound included, and is sampled
  onward from it, with no decode and re-encode in between. 151 and 152 then
  drop the repeated 22 frames before the join.
- **From the last frame**, for anything else: an upload, a clip from before
  the tails existed, an upscale. `RandomImageFromBatch` (128) takes the last
  frame (`start_index: -1`, `num_frames: 1`) and `MiniMaxH3ImageToVideo` gets
  it as `first_frame`. That one frame is the whole bridge; nothing else about
  the source reaches the model.

A tail counts only when it is named after the clip in the source slot — an
upload over a generated clip drops back to the last frame rather than gluing
another clip's ending on.

The difference shows. Measured on the box over three passes each (2026-10-19),
the last-frame seam drifted — contrast climbed 79 → 91, colour cast red, and
every join held a frame — because each pass goes through a VAE decode, an MP4
encode, a decode and a VAE encode before the model sees it again. The latent
seam kept the colour flat, joined without a jump, and carried the voice across.
Compare continuation quality between the two only with that in mind.

The rest of the graph is the same either way:

- The `105:*` nodes are the same sampler stack and the same duration →
  frame-count expression as the other generating graphs.
- `BatchImagesNode` (131) concatenates the source frames with the generated
  ones, `AudioConcatenate` (135) does the same to the two audio tracks, and
  137/138 save the result. **The output is the whole video**, not the segment
  on its own — which is what lets an extension be extended again with no
  reassembly by hand, and from the latents each time, since the result saves a
  tail of its own.

**A clip over 20 seconds is never decoded whole.** 126 reads every frame as
float32, about 12 MB a frame at H3's largest size, and 131/137 re-encode all of
them with the new part, which is why uploads stopped at 20 s. Past that (the
browser measures the clip into `clip_seconds`), `finalize` switches to a file
path. ComfyUI's own `LoadVideo` (160) holds the clip as a file. `Trim Video`
(161) at a start of −1 s keeps only its last second, which `GetVideoComponents`
(162) decodes for 128's last frame. The new part becomes a video of its own
(137), and `ConcatenateVideo` (164) joins the clip to it as encoded video,
streamed packet by packet like the music video's stitch. A clip with no sound
gets one soundtrack over the join (silence, then the new part's) through
`complete_audio`, because the join keeps the first clip's sound layout. Clips
up to 20 s still take the VHS path: ComfyUI's loader reads a browser
recording's fragmented MP4 as a single frame, and those recordings are short.
Tested 2026-12-02 on a 23 s music video: 23 s became 28.17 s, the same size,
with sound, the seam carrying on from the last frame, in 123 s. Clips go up to
ten minutes.

Two consequences worth knowing before changing anything:

- **Duration times the addition, not the result.** Ask for 5 seconds on a
  10-second clip and 15 seconds come back. The control is relabelled *Added
  time* for exactly this reason. Sampling cost stays flat as the clip grows,
  since only the new segment is ever generated; the decode and re-encode of the
  join do not.
- **The prompt does not carry over from the source**, which is the one place
  Extend deliberately differs from Remix. The text that made the source
  describes the source, and `EXTEND_DIRECTOR` reads its input as what happens
  next — handing it the old prompt would ask the clip to do again what it just
  did. That is why `carry` lives on each workflow's `clipTarget` rather than
  being one list in the UI. What it gets instead is the **story so far**: the
  prompt that made the source and every Extend line since, filled in by the
  hand-off and handed to the director as background it must not replay. Without
  it the director knows the clip only from its last frame and re-describes the
  people from that alone, drifting a little further each pass. Like the tail,
  it only applies to the clip it was written about.

## Text to Image

`minimax-h3-image` runs **MiniMax H3 Image** (ComfyUI 0.45+), laid out as
Comfy-Org's template: the CFG-distilled checkpoint at 6 steps of Euler on the
simple schedule, CFG 1. The template's negative is a zeroed conditioning CFG 1
never reads, so the graph samples with a `BasicGuider` instead — identical
pixels at the same seed and size. The text encoder is the video graphs' nvfp4
Qwen3-VL.

Until 0.45 the only H3 in core was the video model, and a still was the first
frame of its shortest clip (Turbo LoRA at 0.38, `er_sde`, 20 steps, about a
minute at 2.5 MP). H3 Image replaced it after a same-seed comparison on four
prompts: much finer texture, exact lettering, and three to four times faster —
16 s at 4 MP, 24 s at 8, 47 s at the model's native 16 MP on a 3090.

Its director, `STILL_DIRECTOR`, is MiniMax's own prompt enhancer system prompt
for this model (MiniMax-H3-Image-PE, `prompt/t2i`) cut down to a plain caption.
The official one also picks the aspect ratio; here the form does, and the
director is told the canvas shape instead.

**Create one**, on every picture control, runs this graph with the hidden
`for_reference` switch: 2 MP, the app's director, queued ahead of anything
rendering, saved under a name of its own and copied into the input directory
like an Edit. See `image-create.tsx`.

## Picture character swap

`minimax-h3-image-swap` is H3 Image's edit mode with akatz-ai's
character-swap LoRA, as the author's example workflow lays it out: `<Picture
1>` is the picture to change and sets the canvas, `<Picture 2>` is the
character, and the instruction is the author's with the target filled in.
Defaults are the author's tested ones — LoRA 1.0, 6 steps, Euler/simple, about
1 MP. Without the LoRA the base model swaps the face and keeps the old clothes;
with it the costume comes across too. About 40 s at 1 MP.

## Music video

`music-video` makes a video for a whole song from one idea and up to four
reference pictures. It is not one long take extended over and over: every
scene is a fresh **Reference to Video** run with the song locked in under it,
and nothing carries between scenes except the pictures, so there is nothing to
drift. What holds them together is the plan.

1. **Scenes.** The browser decodes the song, finds its beats and loudness
   (`src/lib/music-video/beats.ts`), and cuts it into scenes of 4–9 seconds on
   the strongest beats near each target length (`scenes.ts`).
2. **The outline.** The graph runs once with `MUSIC_VIDEO_PLANNER`: shown the
   pictures, each scene's place in the song and its loudness, and the lyrics
   if there are any, it returns a JSON outline — a concept, then per scene the
   part of the song, whether anyone sings, the place and what happens. A
   second director in the same run describes the cast **from the pictures
   alone**, so every scene
   gets the same description of who is in it.
3. **The shots.** `SHOT_WRITER` then writes each scene's shot in a call of its
   own, shown the whole outline. One reply for every shot got the scene count
   wrong on four plans in six and came back as broken JSON; a shot written
   alone is plain text with nothing to parse. Each scene's outline line can be
   edited in the panel and just that shot rewritten.

   **Where the singing is** is measured before the plan, unless *Instrumental*
   is on. The planner can't hear the song: left to guess, it wrote "sings" into
   every scene, and H3 follows the prompt over the track. A fully instrumental
   17 s intro came back sung through, and loudness tricks in the browser were
   little better than guessing. So the song goes through Voice swap's *Find
   the voices* tool (`voice-speakers`: the voice pack's BS-RoFormer, then Find
   Speakers), whose stretches of "speech" on the separated vocal are the sung
   stretches (`src/lib/music-video/vocals.ts`). On a separated vocal an
   instrumental stretch is close to digital silence, −90 to −120 dB against −20
   to −45 while anyone sings, and on three Music 3 songs the stretches matched
   where Whisper hears words. Each scene's line in the scene list then says
   "no vocal", "vocal throughout" or "vocal only at 1.1–6.5 s of the scene".
   The planner writes a no-vocal scene as instrumental. The arriving plan holds
   *Sings* off on any scene under 15% vocal, whatever the reply says, as the
   Instrumental switch does for all of them. A singing scene with a partial
   vocal is written to sing only while it is heard. On a song with a 63–79 s
   break, the two scenes inside it came back instrumental and every scene with
   a vocal sang (2026-12-02). It takes about a minute for a two-minute song.
   Without the voice pack, or if the run fails, the plan goes ahead on the
   planner's guess as before. The measurement shows under each scene's Sings
   switch.
4. **The scenes** render as Reference to Video runs, the song under each one.
   A scene renders from the video's pictures unless it is given its own under
   **Pictures** — someone who appears only there, a place, a prop. Its own
   start as a copy of the video's; while they still start with the video's,
   in the same slots and keeping the same things, the cast description is
   handed to it as to every scene, and once one is swapped or dropped it is
   left out, since it names the pictures by slot (`keepsVideoLook` in
   `project.ts`). The shot writer does not see a scene's own pictures, so a new
   one is named in the shot by number.
   Redo keeps every take, and the take used is picked under the scene. Scenes
   whose runs were lost track of are caught up with by prompt id once ComfyUI
   answers again, like any other run. Ones a ComfyUI restart made it forget can
   be found on the machine by their file order and length (`recover.ts`).
5. **The join.** `music-video-stitch` trims each scene to its window, joins the
   encoded clips without decoding them (`ConcatenateVideo`), and lays one read
   of the song over the whole thing, so the audio has no seams.

A music video then upscales scene by scene with RTX Video — see
[Upscale](#upscale).

## Multi-scene video

`multi-scene` is the music video without the song: one idea told in several
scenes, each with the sound H3 makes for it — a short film, a sketch, a
story. Both are built on `planned-video.ts`, which holds the plan graph, the
pictures, the cast describer and `finalize`; each brings its own planner,
shot writer and controls.

What changes without a song:

1. **The scene count is the user's, the lengths are the planner's.** There
   are no beats to cut on, so **Scenes** sets how many, and the planner gives
   each a length of 4–15 seconds from what happens in it and how much is said
   (about two and a half words a second). Each length is snapped up to one H3
   makes exactly (`storySeconds` in `scenes.ts`), so the clip is the scene and
   nothing is trimmed off it. Every scene's length can be changed in the panel.
2. **Dialogue.** The outline has a `lines` field per scene — `Name: words`,
   a turn per line — which the shot writer quotes word for word. **Dialogue**
   off tells the planner nobody speaks, and every scene with no lines is sent
   with "Nobody speaks in this scene", since a scene director left free writes
   some.
3. **Voices.** Up to two recordings, each with whose voice it is, go under
   every scene, like the pictures — they are what makes one person sound the
   same from scene to scene. A scene can have its own voices (someone who
   speaks only there) or none (a scene its speakers are not in). With two,
   the one whose speaker has the first line is wired last, read off the
   scene's lines and overridable as **Speaks first**; see
   [One voice, one speaker](#one-voice-one-speaker).
4. **Bare scenes.** Reference to Video refuses a run with nothing to build
   from, so a scene with no pictures and no voices is a Text to Video run
   (`scenes.bare`). `check:workflows` holds the two graphs' shared controls
   to the same kinds.
5. **The join keeps each scene's sound.** `multi-scene-stitch` concatenates
   the clips without `complete_audio`, so ComfyUI carries each one's track,
   and without trims. Its audio is still decoded and written again as AAC —
   the same encoder the music video's join uses for the song — so the one
   crash seen there ([music video's join](#music-video)) is not ruled out
   here. The upscaled join reads each upscale's file with sound rather than
   the silent copy.
6. **Scenes that carry on.** A scene marked `continues` is not drawn
   afresh: it is a `minimax-h3-extend` run (`scenes.continued`) of the scene
   before, from that scene's latent tail, with **Only the new part**
   (`segment_only`) on so the clip is just its own footage. The planner
   decides per scene unless **Between scenes** says one continuous take or a
   cut every time, and each scene card has a switch. It is one take, so a
   continuing scene's "Cut to:" is turned into "Then" (`withoutCuts`), and the
   writer is told to open where the scene before ends and, before a
   continuing scene, to end mid-motion. Such a scene waits (`waiting`) for the
   scene before to finish, which the browser watches for, so the tab has to
   stay open for the chain to carry on. It records the take it carried on
   from (`continuedFrom`); a new take of that scene leaves it stale
   (`chainStale`), and the next render makes it again. It renders without
   its own pictures or voices — the carried second holds the people. A tail
   ComfyUI has forgotten (a restart) falls back to the last frame.

Each kind keeps its own project in the browser, so a music video and a
multi-scene video can be in progress at once.

## Create video, from a finished track

The third hand-off, and the only one that is not about a clip.
`minimax-h3-ref` declares it, so pressing **Create video** on a finished song
selects Reference to Video and loads the track into its `Reference track` slot.
The wiring on the graph side is one `LoadAudio` (155) feeding
`ref_audios.ref_audio_0` on the reference node — a variadic input on the same
node the pictures use, so it obeys the same rule: unused means *removed*, along
with its loader, rather than left blank.

Note which workflow that is: `minimax-h3-ref` is **Reference to Video**, the
one with the image slots. `minimax-h3-ref2v` is **Remix**, which takes a clip
and has never had image references — its `MiniMaxH3ReferenceToVideo` gets
`ref_videos.*` and `ref_video_audios.*` from the source and no `ref_images.*` at
all. Neither of those facts changed here.

The pictures are untouched by it. Reference to Video still offers its **four
reference image slots**, each with its own preservation-facet select, each
revealed by the one before it, all wired to `ref_images.ref_image_0…3` exactly
as before. A run can have four pictures and a track, or a track and nothing
else, or the pictures alone as it always could — which is why the first image
slot is no longer `required`. "At least one of two controls" is not something
`required` can say, so the check moved to `finalize`, where both answers are
visible, and throws the same `ParamError` a rejected value does. A run with no
pictures at all also drops `BatchImagesNode` and the director's `images` input:
an empty batch is not an empty list of images, it is a node that cannot produce
the IMAGE its consumer asked for. `referenceFacets` says so in words as well,
because `REFERENCE_DIRECTOR` otherwise writes the `<Picture 1>` citations its
format calls for at a model that was given none.

**A track runs on the same int8 weights as a picture.** A track with pictures
used to come back from ComfyUI as `RuntimeError: The size of tensor a (3) must
match the size of tensor b (2) at non-singleton dimension 0`. That was the turbo
pack's AdaLN injection on a *pruned* base miscounting the timestep rows a
reference block adds, not the model; the pack now reads them off the model's own
`adaln_t_table` ([Larryvrh/ComfyUI-MiniMax-H3-Turbo#16](https://github.com/Larryvrh/ComfyUI-MiniMax-H3-Turbo/pull/16)).
For a while this graph worked around it by loading `minimax_h3_ref2va_bf16` and
`qwen3vl_32b_minimax_h3_bf16` — 118 GB, streamed from system RAM on every step
of a 24 GB card. On a 64 GB box with RAM free that ran at about 4 minutes a step
(15 s, 1 MP), close to the int8 model; with RAM short it fell to 27–42 minutes a
step. On 2026-11-24 the int8 pair took a voice, a track, a clip and a clip's
soundtrack with turbo on, and the swap was removed: same results without 118 GB
of downloads or the dependence on free RAM. If the error comes back, update the turbo pack.

Leave **Turbo** on. At four steps the graph swaps in the pack's four-step
sampler but not the distilled LoRA, which is a switch of its own, and four steps
without it is not a usable take — see the note under the control. **Spectrum**
goes the other way: this graph refuses it at four steps. That is `suppresses` on the same `stepSampler`, and the switch
shows as off with the reason under it rather than being silently dropped.

Three further things are deliberately *not* true of it:

- **It does not set the length.** The video is as long as the Duration control
  says, capped at 20 seconds. A four-minute song is a reference for those
  seconds — and only those seconds actually go: a `TrimAudioDuration` at node
  167 sits between the loader and the reference node, and **How much of the
  track** decides what it is given. The default is the video's own length, the
  *snapped* one rather than the number on the slider, so the reference matches
  what comes back rather than what was asked for. *A set length* reveals a
  seconds control; *all of it* deletes the trim and wires the loader straight
  through, which is the old behaviour and rarely what anyone wants — MiniMax's
  model card puts a reference track at 2–15 seconds, ComfyUI's standalone
  `ref_audios` path truncates nothing, and a three-minute track is thousands of
  latent frames of packed sequence for a five-second video. **Start at** picks where
  those seconds come from, so a song's chorus is reachable and not just its
  intro. Every one of those controls writes its node input through one function,
  for the same reason the director's instructions are assembled by one: a target
  write is an assignment, so each contributor has to produce the whole answer.

  The start is only safe because the track gets measured. `TrimAudioDuration`
  clamps a start to the length of the audio and then raises when nothing is left
  between start and end, which is the one way to fail it — so `AudioUpload`
  reports the length it already reads off the loaded player, `measures` carries
  it into a `measured` param exactly as a video clip's does, and `finalize`
  rejects an impossible start at submit with the track's real length in the
  message. Rejected rather than clamped: quietly moving to a different part of
  the song is worse than being told, and this is a number someone typed. With no
  measurement — a form submitted before the player has its metadata — the start
  is passed through, which is the risk every run took before the control
  existed.
**What to keep from the clip's sound** decides what the generated audio owes an
attached recording. H3's format carries its own markers for this, separate from
the ones a picture takes — `fully_copy`, `partially_copy`, `reference`,
`weak_reference` — and the director was picking one by judging how sweeping it
thought the request was. The control is the user saying it outright:

The answers are the cells of a grid — what is said, and how it sounds — plus the
music and room tone underneath both:

| Answer | Marker | Words | Voices | Music and room |
| --- | --- | --- | --- | --- |
| Keep it exactly | `fully_copy` | kept | kept | kept |
| Same voices, new words | `partially_copy` | new | kept | kept |
| Same words, new voices | `partially_copy` | kept | new | kept |
| New words and voices | `partially_copy` | new | new | kept |
| Nothing — the whole soundtrack fresh | `weak_reference` | new | new | new |

*Same voices, new words* is the one worth knowing about: it is
[voice referencing](https://www.rundiffusion.com/minimax-h3-prompt-guide), where
the reference guides timbre and delivery while the lines come from the prompt.
*Same words, new voices* is its mirror, and the one case where **Words in the
clip** stops being optional — the director has to write lines it has never
heard, so the transcript is the only copy of them there is.

They name what to take rather than how much of it, which is how MiniMax frames a
reference — there is no documented dial for *degree* of reuse, so offering one
would be inventing a control the model does not have.

Remix defaults to **Keep it exactly**, which is what its director assumed before
the control existed. A reference clip defaults to **New words and voices**:
there the clip is a reference rather than the thing being rebuilt, and switching
its soundtrack on at all is a choice to use it for something — so the room and
any music carry, and the speech does not. The block is written to
*lift* the standing preservation rules rather than sit beside them — REMIX_DIRECTOR
spends a page on holding `<Audio 1>`, and an appendix that merely disagreed
would be a director told two things.

**Words in the clip** follows that grid. It exists so the model does not sing its
own words over speech it cannot hear, which is a problem only while those words
are being reused — so on the three answers that write new ones the transcript is
withheld from the prompt as well as from the brief, rather than the prompt
carrying the very lines the rest of it says to replace. Which answers those are
is derived from the list rather than written down twice, so a sixth cannot be
added without deciding it.

- **It is not the output soundtrack.** H3 generates its own audio; the track
  conditions it. `referenceTrack` in `minimax-common.ts` tells the director so,
  because left alone it writes a `non_diegetic_music` section inventing a score
  — which then asks the model for a second piece of music over the one it was
  handed. The director never hears the track: the rewrite stage is shown images
  and nothing else.
- **Nothing here can hear it, so the words have to be typed.** That is
  **Words in the track**, revealed by the track and empty by default. Without it
  the model is handed a recording and asked to generate audio over it with no
  idea what is being sung, so it writes its own words — which is the usual
  reason a vocal comes back not matching the song it was built around.

  It writes *the prompt*, not only the director's brief, which is the whole
  point of where it is wired. The rewrite is optional — **Send my prompt as
  written** deletes the rewrite node outright — so anything that reached H3 only
  through the director would silently vanish for exactly the people who chose to
  write the format by hand. So `promptTarget` in `minimax-common.ts` is the
  prompt's equivalent of `directorTarget`: several controls write the same node
  input, and each of them assembles the whole string, because a target write is
  an assignment and the last one to run would otherwise win with half an answer.
  The words land under a `THE WORDS IN THE REFERENCE TRACK` heading after
  whatever was typed, verbatim. They are not wrapped in `<d>` tags here — the
  grammar requires the language tag to agree with the text, and this app has not
  been told which language it is looking at.

  The director gets a second block, `referenceLyrics`, saying what that heading
  is and what to do under it: copy the words character for character into
  `detailed_description` inside `<d>` tags with a language tag that matches, in
  order, only as many as fit the video's length, never translated or tidied or
  extended. Bracketed section tags are named as structure rather than words, so
  a lyric sheet straight out of the music workflow goes in as it stands without
  anyone singing `[Chorus]`. Whoever performs them gets a speaker ID; with
  nobody on screen performing, they are written as an off-screen vocal rather
  than dropped.

  With no track attached the block is not written at all, however much is in the
  box — a lyric sheet for a song this run is not being given is words the model
  would perform over silence.
- **Nothing is carried across.** The music workflow shares two param ids with
  this one and means something different by both: its `prompt` describes a
  record rather than a scene, and its `duration` counts minutes where this one
  counts seconds. A carried value is written into the destination's form
  *unclamped*, so that second one would arrive out of range and be rejected at
  submit.

  The lyrics are not carried either, tempting as it looks now that both
  workflows have a box for words. With **Write the lyrics for me** on, the music
  run's `lyrics` value is whatever was sitting in the hidden box while a second
  director wrote the words that were actually sung — `finalize` rewires the node
  to the lyricist, so what was performed never passes through that param at all.
  Carrying it would paste a lyric sheet the track does not sing, confidently,
  into the one field whose whole value is being exact.

Uploading a track by hand works too, and is capped at 4 MB like any other
upload — which a few minutes of mp3 will exceed. The button has no such limit,
because it is the same server-side copy Remix and Extend make.

## A voice, as a reference of its own

**Voice reference** is the second standalone audio slot, and it exists because
the first one is a score. The two take the same kind of file and are for
opposite things: a track plays under the scene and nobody on screen produces it;
a voice belongs to a person in the picture, gets a speaker ID, and never goes
near `non_diegetic_music`. Attach a face and a voice and the person in the
picture speaks in the voice from the file — MiniMax's own
[voice referencing](https://www.rundiffusion.com/minimax-h3-prompt-guide), which
this app had the vocabulary for and no way to reach.

**Two slots rather than one control with a purpose select**, because the node
takes both at once. `ref_audios` is variadic to three — `/object_info` says so —
and numbers what it is given in wiring order, so a run can carry a score *and* a
voice and the director can be told which `<Audio N>` is which. One control read
two ways would have been a control the director could only guess at.

Which makes the numbering load-bearing, and it is now computed in one place.
`audioLabels` in `minimax-common.ts` takes what this run carries and returns the
label for each: a clip's soundtrack takes `<Audio 1>` and pushes both standalone
ones down, then the track, then the voice. Three appendices read it —
`referenceVideo`, `referenceTrack` and the new `referenceVoice` — and they have
to agree, because a director told the voice is `<Audio 2>` while the model was
handed it as `<Audio 1>` writes a prompt about a reference that is not there,
and nothing downstream can see the disagreement.

`finalize` is the other half of that. The two standalone inputs are a *list*,
under the same rule `leadingReferences` enforces for the pictures: a voice with
no track has to ship as `ref_audio_0`, because left in slot 1 with a hole in
front of it what the model is told is that it has two references and the first
is missing. So the list is rebuilt from scratch on every run rather than patched
— and `finalizeCases` carries the pair that proves it, a voice alone and a voice
beside a track, since those differ by exactly the renumbering.

Three further things about it:

- **What to keep from the voice** is the same five-answer grid the clip's
  soundtrack uses, defaulting to *Same voices, new words* — the answer this slot
  exists to make reachable. The recording supplies the timbre, the accent and
  the pacing; the lines come from the prompt. **Words in the voice reference**
  is revealed only on the two answers that reuse what was said, derived from the
  grid rather than listed, exactly as Remix's is.
- **The trim is a fixed window, not the video's length.** That is the one thing
  about a score that does not transfer. A track is cut to the length of the
  video it plays under because matching the two is the point; how long the video
  runs says nothing about how much recording it takes to establish how somebody
  sounds. Ten seconds by default, inside MiniMax's documented 2–15s, with
  **Start at** to move past a silent or noisy opening — and the same
  measure-and-reject safety the track's start has, since it is the same
  `TrimAudioDuration` failing the same way.
- **A voice runs at whatever step count you choose, on the int8 weights.** It
  used to pin the steps to four and swap in the bf16 pair; neither survives —
  see "A track runs on the same int8 weights as a picture" above. Four steps is
  still refused without Turbo, which is about the sampler rather than the
  voice: `h3StepSampler.requiresTurbo`.

`REFERENCE_DIRECTOR` gained the audio half of H3's format along with it, which
it had never had. `subject_definitions` described only "reusable visible
content" and `retention_analysis` listed only the four *visual* markers, so an
attached track was a labelled conditioning block the prompt never once cited —
zero occurrences of `<Audio 1>` in the assembled system prompt, against a page
of careful `<Picture N>` citation. Both sections now name `<Audio N>` and the
audio markers (`fully_copy`, `partially_copy`, `reference`, `weak_reference`),
lifted from `REMIX_DIRECTOR`, which had them all along.

## One voice, one speaker

A voice reference used to reach every speaker in a scene. Attach a face and a
voice, write a two-person argument, and both people came back speaking in the
recording — however firmly the prompt said otherwise. Part of that is H3: the
same leak is reported upstream for plain text voice descriptions
([Comfy-Org/ComfyUI#15454](https://github.com/Comfy-Org/ComfyUI/issues/15454)).
Part of it was the director, which was telling the model to do it:

- The default answer on the keep grid said to "say that the voice heard in the
  reference is what speaks" the lines — all of them, from a block that outranks
  everything above it.
- It marked the voice `partially_copy`, which MiniMax's format defines as
  copying part of the recording. Voice timbre is `reference`. The voice slot now
  overrides the marker through `audioKeep`'s `overrides`; the grid itself is
  unchanged for Remix and the clip, where that answer does copy layers.
- The voice was never bound to a speaker ID. MiniMax's form is
  `<Audio 1> is the voice-timbre reference for <Subject 3> (S1)`, and
  `REFERENCE_DIRECTOR`'s example now follows it.
- Nothing said what to do with anyone else. `referenceVoice` now tells the
  director to cite the label only beside its own speaker — never in a negation
  beside another — to give every other speaker a concrete, contrasting voice
  repeated on each of their lines, and to let the referenced speaker have the
  first line where it can. That last one is a hypothesis: a standalone
  `ref_audio` sits immediately before the generated audio, so the first voice
  after it is the likeliest to inherit it.

Two controls came with it. **Whose voice** says, in the user's words, which
speaker a recording belongs to, so the director is not guessing in a scene with
two candidates. **Second voice** is a third standalone audio — `ref_audios`
takes three, and a track and one voice left one free — always voice
referencing, revealed by the first and counted only beside it, so a stale second
file with the first emptied is dropped rather than shipped as the only voice.

The director changes were not enough on their own. A two-person scene with one
voice reference and a text-voiced second speaker (a well-known actor the model
already knows) still gave both people the recording until the *prompt* changed
too. What cleared it, tested 2026-09-29, with **Whose voice** filled in:

- **The referenced speaker has the first line.** The recording sits directly in
  front of the generated audio, and the first voice after it inherits it.
- **A fixed script of a few short lines**, about twenty words for twelve to
  fifteen seconds. "Improvised", "slightly different phrasing" and "he argues
  that…" invite extra speech nothing binds to a speaker.
- **One close-up per line**, so each voice has its own face and its own stretch
  of audio, and no overlap or interruption — overlap is where voices merge.
- **The other speaker's voice described on each of their lines**, in positive
  terms only, and the recording never mentioned in the prompt at all.

The director already asks for most of this, but it does not reorder or cut a
script the user wrote, so a prompt that fights it wins. The tips say the same.

## A clip as a reference

**Reference clip** takes a video the same way the slots above take a picture,
and for the thing a picture cannot supply: how someone moves. It sits alongside
the pictures rather than instead of them, so a run can carry four stills, a
clip, and a track at once.

This is not Remix. There the clip *is* the video being rebuilt, and the director
is told to preserve its shots, its edit and its camera. Here it is one reference
among several and the target is a new scene — `referenceVideo` in
`minimax-common.ts` spends most of its words on that distinction, because a
director carrying Remix's instinct re-cuts the source instead of building what
was asked for.

The wiring is four nodes. `VHS_LoadVideo` (170) reads the clip, a
`ImageScaleToTotalPixels` (171) scales it to the size of the video being made
and feeds `ref_videos.ref_video_0`, and the loader's own audio output feeds
`ref_video_audios.ref_video_audio_0`. A `VHS_SelectEveryNthImage` (172) strides
that same batch down to about five frames for the director to look at, at a
stride a `ComfyMathExpression` (173) works out from the frame count the loader
reports — the rewrite stage is shown images, so there is no such thing as
showing it a video.

**VHS's loader rather than ComfyUI's own, and that is load-bearing twice.**

`force_rate` resamples the clip to 24 fps, which matters because there is no
resampling anywhere in `nodes_minimax_h3.py`: whatever batch reaches
`ref_videos.ref_video_0` is *interpreted* as 24 fps, and the node's own tooltip
says so. A clip left at its own rate is read at the wrong speed by exactly the
ratio — and the rate is rarely what you would guess. A webcam recording made by
this app measured **16.87 fps**, not 24 and not 30, so read as 24 it would have
run 40% fast.

And VHS can read a file the core loader cannot measure. A browser's
`MediaRecorder` writes a *fragmented* MP4 — a streaming encoder that never goes
back to fill in the header — so its `mvhd` duration is `0` and every sample
table (`stsz`, `stts`, `stco`, `stsc`) has zero entries. ComfyUI's own
`get_frame_count` falls back to decoding and counting but bounds that loop by
the container's duration, so it returns **1**; anything selecting frames from
the VIDEO then hands on one frame, and the reference node rejects the run for
having fewer than five. VHS demuxes the same file and reports its real 14.9
seconds.

**The clip is scaled to the output's own frame size**, which is the difference
between a reference that costs about what a generated frame costs and one that
costs nearly twice as much. The reference node has no opinion about the output:
its canvas is a 768 short edge, and its only restraint is that it will not
upscale. So a 1280×720 recording is conditioned on at 1280×704 — 901,120 pixels
against the 504,832 of a frame at 0.5 MP, **1.8× the area, carried
through every sampling step**. `ImageScaleToTotalPixels` takes it to 960×544
instead, on the same **Frame size** control that sets the output, capped at
`REF_MAX_MEGAPIXELS` so the top of that range does not drag a 2 MP reference
through the run. `resolution_steps` is 32 because the reference node rounds its
own canvas to multiples of 32, and landing on one is what stops it resampling a
second time.

**What to keep from the clip** is the control the clip was missing, and its
options are deliberately *not* the ones a reference picture gets. MiniMax's own
guidance is blunt: a reference video pins motion, camera, grade and grain —
[not identity](https://www.atlascloud.ai/blog/tips/minimax-h3-reference-to-video).
Identity comes from a still. So the answers here are **Motion and camera** (the
default, and what a clip is actually for), **Motion only**, **Look only**, and
all three together; there is no "keep the person", because a clip cannot hold
one. Attach a reference image for that and let the clip move it — which is the
combination the guides recommend, and which the director is told to write as a
transfer: *"Transfer the two-step turn from `<Video 1>` to the woman in
`<Picture 1>`, preserving her identity."*

Two things follow from that guidance and are written into the director. `<Video
1>` takes its own line in `subject_definitions` stating what it *provides*
rather than who is in it — *"`<Video 1>` provides the measured walking pace and
the slow half-orbit camera move"* — since it is not a subject. And a clip drags
the source's grade with it whether or not it was asked to: *"you cannot ask one
call for the same look and the opposite light."* Where the user's text calls for
lighting, a palette or an era the clip does not have, the director is told to
put that look firmly in the style line before `[Shot 1]` and not to describe the
clip's own grade at all.

The director is also told, above all of it, that the user's text says what the
target video is, that the clip is a reference brought into it rather than the
thing being edited, and that where the text describes a subject the clip does
not contain, the text wins outright.

**Use the clip's sound** decides whether the soundtrack goes with it, and it is
**off by default**, unlike Remix. That default is
the point rather than a detail: `ref_video_audios` pairs with `ref_videos` by
index and the node fuses the two into a single `video_audio` conditioning block,
which is the same shape Remix hands the model to mean *reproduce this*. A run
whose prompt asks for new dialogue is then arguing with its own conditioning.
`ref_audios` would instead emit a `video` block and an unrelated `audio` one — a clip and a sound
beside it, rather than a clip that sounds like this. **Remix was doing the
second of those and now does the first.** Its labels are unchanged: references
are presented as images, then each video preceded by its own soundtrack, then
standalone audio, numbered 1-based per type, so a lone video is `<Video 1>` and
`<Audio 1>` either way and `REMIX_DIRECTOR` needed no edit.

That numbering does move here, and it is the only place in the app where a track
is not `<Audio 1>`: attach both a clip's soundtrack and a reference track and
the soundtrack takes `<Audio 1>`, pushing the track to `<Audio 2>`.
`referenceVideo` spells that out, since it is the one thing the director could
get backwards.

Three limits worth knowing:

- **A clip runs on the int8 weights**, like a track and a voice. It hit the same
  turbo-pack failure a track did, and the same pack update fixed it; see above.
- **Fifteen seconds reach the model; twenty may be uploaded.** MiniMax documents
  a reference video at 2–15s, and that fifteen is a budget shared with reference
  audio rather than a per-file limit, so `frame_load_cap` stops there and
  nothing past it is decoded. The upload limit is higher on purpose: a longer
  file is truncated rather than refused, since the reference node truncates to
  the generated video's frame count anyway and turning someone away to trim a
  clip by hand buys nothing. The in-app recorder stops at the budget rather than
  the upload limit — footage past it is discarded, and recording it would only
  spend the bitrate allowance on frames nothing will see.
- **The length is not what decides the cost.** A reference
  video is encoded to latent frames that ride through *every* sampling step
  alongside the ones being generated, so its cost is added to the sequence for
  the whole run rather than paid once at the start. But the node truncates a
  reference to the generated video's own frame count (`frames[:frame_count]`),
  so what the model carries is `min(clip, video)` — and the expensive case is
  therefore not a long clip but a clip *as long as the video*, which doubles the
  sequence. That ceiling is 2× and it is reachable at any length: six seconds of
  reference against a five-second video already sits there.

  | video | 3s clip | 6s | 10s | 15s | 20s |
  | --- | --- | --- | --- | --- | --- |
  | 5s | 1.48× | 2.03× | 2.03× | 2.03× | 2.03× |
  | 10s | 1.24× | 1.60× | 1.96× | 2.03× | 2.03× |
  | 20s | 1.12× | 1.31× | 1.49× | 1.74× | 2.00× |

  So a short reference is what keeps a run quick, and a low cap only ever
  punished the long-video runs where a short clip was already cheap. MiniMax
  documents 2–15s; past fifteen is outside what they describe rather than
  outside what the node takes.
- **4 MB and a 768px short edge**, with a 1-second floor because the node
  refuses anything under five frames outright — `minSeconds`/`maxSeconds` on the
  param, checked in the browser before the upload starts. Unlike Remix and
  Extend nothing hands a clip to this slot server-side, so every one of them
  goes through the browser and the 4 MB cap really binds.
- **Nothing past the cap is ever decoded.** `frame_load_cap` is counted in
  frames at the forced rate, so the loader stops there rather than reading a
  long clip and throwing most of it away. Turning the sound off drops the
  reference input but not the loader, which is where the frames come from too.

**Or record one.** The camera button under the clip slot opens `VideoCapture`,
which records with the device's own camera and microphone and hands the file to
the same upload path a clip picked off disk goes through — so it is measured,
size-checked and refused on exactly the same terms. Two things shape it: the
bitrate is budgeted *before* recording from the size cap and the length limit,
because a recording cannot be re-encoded smaller afterwards the way an oversized
photo can; and the recorder stops itself at the limit rather than trusting
anyone to watch a counter. It prefers MP4 where the browser will record one and
falls back to WebM, which Firefox makes non-hypothetical.

## How the hand-offs are wired

The buttons on a result (Remix, Swap, Extend, Upscale, Voice, and the track and picture ones) are registry-driven: a workflow declares
`clipTarget: { action, accepts, sourceParam, carry? }`, and `studio.tsx` finds
the destination for each action rather than naming a workflow id. Registering a
different graph behind Extend moves the button with it, and a build with no
workflow declaring an action simply does not render that button.

`accepts` is what keeps a track out of a `LoadVideo` node: the result view
offers the video actions on a file `REUSABLE_VIDEO` matches and the audio ones
on a file `isAudioOnly` matches, so the question is asked of the file that came
back rather than of the workflow that made it. In the history, whatever a
hand-off produces is threaded under the generation it came from (`derivedFrom`
on the job, `lineageOrder` in `jobs.ts`) — the same indentation serves remixes,
extensions and videos built from a track.

## Audio

Every video graph decodes an audio track into `CreateVideo`, so they set
`hasAudio: true`. The result player does not autoplay audio workflows —
browsers only allow autoplay while muted, which would throw away the
soundtrack the model just spent minutes generating.

Music produces no picture at all, which the app tells from the file that came
back rather than from the workflow that made it — `isAudioOnly` in `jobs.ts`
tests the extension, so history entries still answer correctly after a workflow
has been renamed or removed. An audio result gets an `<audio>` player instead of
a 60vh black rectangle, a small note glyph in the history list, and
`contentTypeFor` learned the audio MIME types so an mp3 is played rather than
downloaded.

An audio entry also gets a **play button on its own row**, because the stage is
where the scrubber is and the stage is at the top of the column — hearing
something made an hour ago otherwise meant scrolling up and then finding your
place again. One `<audio>` element serves the whole list rather than one per
row, which is what makes only one track playable at a time and what keeps a
playing track alive when the day it is in is collapsed. It stops itself if the
row is forgotten, since there would be no pause button left to press. The Generate button reads "Generate music" from the workflow's
`makes` field, and a finished mp3 raises a notification that says so.

## Music

`minimax-music3` runs **MiniMax Music 3**. The graph is ComfyUI's own template
for the model, and the only thing added to it is what the two directors write.

| Control | Writes | |
| --- | --- | --- |
| Describe the music | node 44, via the caption director | One line is enough |
| Write the lyrics for me | — | Adds the lyricist at node 47 |
| What the song is about | the lyricist's system prompt | Only while that switch is on |
| Lyrics | `37:13.lyrics` | Verbatim. Empty means instrumental |
| Plan the sections | node 47, filtered through node 48 | Only while the box is empty and the lyricist off |
| Length | `37:13.max_duration`, plus every director | A target; the cut-off is derived from it |
| Seed | `37:38.seed` | Feeds the AR stage and the sampler both |
| Steps | `37:9.steps` | The diffusion stage only |
| Caption guidance | `37:13.cfg_scale` | Holds structure, and the ending |
| Sampler CFG | `37:9.cfg` | Holds the sound. Leave it |
| Top-k | `37:13.top_k` | The one that actually holds a length |

Nothing here sits behind an Advanced disclosure. The two that used to —
guidance and Top-k — turn out to be what decides whether two runs of the same
prompt come back the same length, which is not expert trivia.

**Two inputs reach the model and they are not alike.** `caption` is the music
description and comes from the director at node 46; `lyrics` is what gets
*performed*, and by default it goes from the form to the model untouched. That
asymmetry is the thing to hold on to — anything that lands in the lyrics field
is sung, including a sentence that was meant as commentary.

**The caption is a structured format, not prose.** Music 3 reads three fixed
headings with fixed field labels under each: `Global Metadata` (BPM, key, genre,
emotional progression, imagery, production profile), `Vocal Details` (timbre,
style, harmony, effects) and `Arrangement` (instrument lifecycles, groove,
textures). `MUSIC_DIRECTOR` in `music3-director.ts` writes exactly that. The
field names are copied from the template files in
[MiniMax's music-caption-rewriter skill](https://github.com/MiniMax-AI/MiniMax-Music3#prompt-enhancement)
rather than paraphrased from its prose, because they are what the model was
trained to read. What could not be borrowed is the skill's other half: it works
by progressive disclosure over a thousand bundled reference captions, and this
is one chat completion with no filesystem. So the output contract, the
precedence rules and the refusal to invent unstated facts came across; the
retrieval did not.

The precedence rules are the skill's own five rungs, in its order: user
requirements, then section-local directives from bracketed tags, then caption
implications, then reference characteristics, then conservative defaults. Only
the fourth is reworded here, since there are no reference templates on this side
of it. What the skill has no answer for is length — it accepts a desired length
as a constraint and then defines no mechanism for honouring one, its Arrangement
being "a section-by-section timeline" with no times in it. Everything below
about section sizes is a local extension for exactly that reason.

**Lyrics have three possible sources.**

| Source | When | Wiring |
| --- | --- | --- |
| What you typed | The box has words | Straight to `37:13.lyrics` |
| A second director | *Write the lyrics for me* | Node 47's output, linked in by `finalize` |
| A section plan | The box is empty, *Plan the sections* on | Node 47's output through node 48, linked in by `finalize` |

Node 47 does both of the last two — one node class, one client, two system
prompts, and never both jobs on one run — so `lyricistPrompt` decides which
instruction it gets and `finalize` decides what its output feeds.

The lyricist at node 47 is the same node class as the caption director on the
same client, so it needs nothing new installed, and **its user message is node
46's output**. Reading the finished caption is what lets it know the genre, the
tempo, the singer and the arrangement it is writing into without any of that
being described twice. What the song should be *about* travels the other way, in
the system prompt, because the prompt input is taken and the caption is the
better thing to spend it on.

**An empty box means instrumental, and that took some defending.** The caption
is what decides whether there is a voice, so the instrumental instruction now
overrides your own description where the two disagree — the starting description
asks for a soft female vocal, and leaving that in while clearing the lyrics is
the usual way a track meant to be instrumental comes back sung. `Vocal Details`
is written as a refusal with its four lines given verbatim, and a voice is
banned from every other field by name.

**The section plan is transcribed from the caption, and filtered on the way
out.** The lyrics field is Music 3's structural channel — `normalize_lyrics`
keeps every bracketed tag, lowercases it and puts it in the prompt after
`[start]`, and ComfyUI's own template note says the tags "are the only
executable structural instructions; the lyric text itself only conveys mood". An
instrumental sends that channel empty, which is a fair part of why it is the
case that comes back shortest. `SECTION_PLANNER` fills it with a list like
`[Intro - 12 seconds]`, `[Theme - 40 seconds]`, `[Solo - 35 seconds]`,
`[Outro - 15 seconds]`, summing to the target.

Writing it at node 47 is what makes the plan and the caption the same piece of
music: node 47 reads node 46's output, so the sections in the plan are the ones
the caption described, at the lengths it gave them. The app used to compute this
list from the duration alone, which was exact and generic — a row of identical
blocks, with the caption asked to bend its arrangement to fit them.

The reason it was computed is still true and is now handled at node 48. Whatever
lands in the lyrics field is performed; this app never sees node 47's output,
which reaches the encode node over a link inside ComfyUI; and an LLM asked for
tags and only tags writes "Here is the plan:" often enough that the sentence
would eventually be sung, in the one kind of track that is meant to have no
singing at all. Node 48 is a `RegexReplace` — a ComfyUI built-in, so no new pack
— that deletes every line not opening with a bracket. That is safe here and
nowhere else: a plan is nothing but tags, whereas in a lyric sheet the
unbracketed lines are the song. `finalize` therefore wires the filter into the
plan path only.

*Plan the sections* turns the whole thing off, and appears only when neither the
box nor the lyricist is supplying anything.

### Length is a target, and the sampler decides the rest

The slider is the **target**: what the caption, the lyric sheet and the section
plan are each written to fill. Nothing carries it to the model as a number —
`max_audio_frames` never reaches the text, and MiniMax's own generation API has
no duration field either, only `max_new_tokens` — so a target exists in this
system exclusively as structure someone was told to write.

`max_duration` is a different quantity: a **decode limit**. ComfyUI's node hands
it to the autoregressive stage, which generates acoustic frames until it emits
its own end token or reaches that limit, whichever lands first — and the latent
is then sized from what was actually produced, which is why a short song is a
short file rather than a long one padded with silence.

The two used to be one control, which punished the run that went right: a
caption landing the song exactly on the target lost its last bar to a cut-off
placed exactly there. `ceilingSeconds` now derives the limit from the target
with about 15% headroom. Unreached headroom costs nothing — those frames are
never generated — and what it buys is the occasional take that runs slightly
long, which is the better failure.

The slider stops at **five minutes**, MiniMax's own claim for the model. The
node would take six (9000 frames at 25 a second), and that gap is what the
headroom lives in.

That leaves two levers, and they are not the ones you would guess:

- **Structure, in the caption.** The director is told the target and asked
  to spend it as a section list — sections in order, each sized in bars, repeats
  or seconds, that takes that long to play. It is explicitly told *not* to state
  the duration as a fact anywhere, because MiniMax's own caption templates carry
  BPM, key, genre and an arrangement and never a running time, so a line saying
  the piece lasts 3:40 is text the model was not trained to act on. Typing a
  length into your own description has the same problem.
- **Top-k, which acts mechanically.** The end-of-song token is an ordinary
  candidate in the same draw as the audio codes: `_sample_c0` takes the top
  `top_k` of the conditioned logits, softmaxes and samples one. So a song ends
  the frame that token happens to come up, and it can only come up on a frame
  where it ranks inside `top_k`. At 25 frames a second a four-minute take is
  6000 draws, so a per-frame stop chance of even 0.03% ends it early more often
  than not — which is why length varies so much between runs of the same prompt,
  and why no amount of caption wording fixes it. Narrowing `top_k` removes the
  candidate instead of shrinking a probability. 20, then 12; below about 10 the
  music flattens.

Since the ending is a draw, it is decided by the seed — so **Reuse seed** on a
take that came back the length you wanted keeps it while you change other
things.

### The two guidance scales

Music 3 generates in two stages, and each has its own CFG:

| Control | Node input | What it guides |
| --- | --- | --- |
| Caption guidance | `MiniMaxMusic3TextEncode.cfg_scale` | The autoregressive stage that writes the song as tokens — genre, sections, where it ends |
| Sampler CFG | `KSampler.cfg` | The diffusion stage that renders those tokens into audio |

Both ship at 1.7, in this export and in ComfyUI's template, and that coincidence
was once the argument for driving them from one control. It does not survive
reading what they do: raising guidance to hold a length is advice about the
first stage, and carrying the renderer up with it changes how the audio sounds
for no reason anyone asked for. Caption guidance at 2.0–2.5 is worth trying
alongside a lower `top_k`; Sampler CFG is the one to leave alone.

## Upscale

Makes a finished clip larger and sharper, up to 4K, and keeps its sound. Open
it from a result's **Upscale** button, or pick it in the workflow list and
attach any clip up to 1080×1920 and ten minutes long (a minute until
v0.38.0; it always ran in batches, so length costs time, not memory: a 70 s
clip to 1080 px came out whole on 2026-12-02). **Upscaler** picks how: RTX
Video, the default, or SeedVR2's 7B or 3B, which are labelled very slow. The
graph holds both, and `finalize` deletes whichever was not chosen. The time
estimate is learned per upscaler (`estimateBy`), since one takes seconds and
the other most of an hour, and SeedVR2's files are an optional download
(`optionalNodes`, `--extras seedvr2`). A machine missing SeedVR2's node classes
is told SeedVR2 is unavailable rather than that Upscale is (`optionalNodesFor`);
Character swap's new voice works the same way for the Sorant voice pack.

RTX Video is NVIDIA's RTX Video Super Resolution, through Comfy-Org's Nvidia
VFX node pack, so it needs an RTX card.

It replaced SeedVR2 as the Upscale after an A/B on a 3090 (2026-10-23): a
5-second clip to 1080 px took 8.9 seconds against SeedVR2's 14 minutes, and
4K took 23 seconds. It sharpens what is there and keeps the clip's colour and
shading; SeedVR2 adds more fine texture but warms the colour, raises the
contrast and reshades faces. Neither adds flicker. SeedVR2 stays as a
[choice](#seedvr2).

The node scales by a multiplier, so the graph works one out from the clip's
own size and then resizes to the exact **Output size** — the node rounds to a
multiple of 8. It runs in 49-frame passes of the same Meta Batch Manager as
SeedVR2, so a 4K clip never holds more than a couple of seconds of frames in
RAM. **Mode** is NVIDIA's `ULTRA` (for compressed video, which every H3 clip
is) or `HIGHBITRATE_ULTRA` (for a clean source). **Frame rate** works as below. Expect well under a minute for a 15-second clip at 1080 px.

A music video's upscale uses RTX Video, at 1080 or 4K and 24 or 48 fps, and
so does a chained Character swap's — see [Character swap](#character-swap).

### SeedVR2

SeedVR2 is slow, and invents fine texture rather than only sharpening — the
one to try on a soft source. It goes up to 1080 px. It is Comfy-Org's SeedVR2 template with four changes, each measured on a 3090
before it went in:

- **It runs in batches** of 97 frames (about four seconds) through
  VideoHelperSuite's Meta Batch Manager. Run on a whole clip at once, the frame
  copies ran a 64 GB machine out of RAM at 1080 px; in batches RAM follows the
  batch, not the clip.
- **Fixed 21-frame temporal chunks**, not the template's "auto". Straight after
  an H3 run, auto sized its chunks to one frame each, so nothing kept the
  upscale steady from frame to frame.
- **1024 px VAE tiles.** The VAE is nearly the whole cost of this graph, and at
  512 px tiles it ran twice as long.
- **The clip's own frame rate and soundtrack** go back on at the end, so the
  result plays exactly as long as the source.

**Upscaler** picks the 7B sharp build (the more natural) or the 3B (less
VRAM, harsher edges). **Colour match** defaults to LAB, which stops colour
wandering between frames — SeedVR2 on its own does, and it shows as blips.
**Frame rate: Double it** adds a RIFE in-between frame for 48 fps; FILM is the
slower alternative under Advanced. Expect about 20 minutes for a 15-second clip
at 800 px on a 3090.

## Edit image

Every picture control has an **Edit** button. Type what should change, press
Enter, and about half a minute later the edited picture is in the slot. The
strip of versions under it is undo and redo, **Hold to compare** shows the
original, and **Another take** re-rolls the last change — about 9 seconds,
because the encoded picture and instruction are reused.

It is MiniMax H3 Image's edit mode on core nodes, laid out as Comfy-Org's
template, and it is not in the workflow picker. It replaced FLUX.1 Kontext dev
on 2026-11-23 after six edits on both engines (an outfit change, adding an
object, a scene change, a relight, new chalkboard words): H3 held faces and hair
where Kontext straightened curls and once changed the hair and the jacket
colour, followed the instruction as well or better, and took about 28 seconds
warm against Kontext's 49. It is also the model Text to Image already loads, so
Edit no longer needs a 29 GB model of its own.

- **6 steps of Euler, simple schedule, CFG 1** — what the distilled checkpoint
  is made for. Steps are the one setting behind the settings button on the
  edit bar (`image-edit-settings.ts`).
- **The picture keeps its shape.** It is scaled to 1 MP on a 32 px grid, the
  canvas is read off it, and it goes in as `<Picture 1>`. The template scales
  to 16 MP; an Image to Video run inherits this frame, and 1 MP is where H3
  video stops.
- **Your instruction goes in as typed.** The template's prompt enhancer is off;
  faces held without it.

An edit is queued at the front, so it waits only for the video already
rendering. The result is copied into ComfyUI's input folder and goes into the
next run like any other upload.

