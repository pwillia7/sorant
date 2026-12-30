# Findings: directing H3 with a 3D blocking clip

What a very good MiniMax H3 music video did differently, and what Soran't could
take from it. This is a list of ideas to test, not a description of the app.

## Sources

- [Happy for a Minute: the whole music video in 3D](https://github.com/vrgamegirl19/VRGDG_CustomNodePack/blob/main/demos/happy-for-a-minute-3d/README.md): four people, the main source.
- [I Missed Me](https://github.com/vrgamegirl19/VRGDG_CustomNodePack/blob/main/demos/i-missed-me-3d/README.md): one person, the first version of the method.
- [Face Fix for MiniMax H3](https://github.com/vrgamegirl19/VRGDG_CustomNodePack/blob/main/optional_nodes/face_fix/README.md) and its `HQ_MultiPerson` / `LowVRAM_MultiPerson` workflow files, which the settings below were read from.

Read 2026-12-29. **Outcome, 2026-12-30:** we rendered 43 test videos. The 3D clip never scored better than the same staging plan written as text, and rendering with the text alone was about 40% faster, so the 3D clip is not being added. Shot planning in the director's prompt (`src/lib/workflows/shot-plan.ts`) is what shipped; its two newest rules, on the order of events and whole heads in frame, were only checked in scripts, not in rendered videos. The rest of this file is as written before those tests. Timings and
quality claims are the author's, on an RTX 5090 (32 GB). Ours is a 3090 (24 GB).

## How the demo works

Three inputs, each with one job:

| Input | Controls |
|---|---|
| A crude 3D "blocking" clip, `<Video 1>` | Camera, cut times, where everyone is, which way they face, who holds what |
| Up to 6 pictures | How people, places and props look |
| The prompt | Every arm, hand, leg and face movement, and the words sung |

There are no start frames. An agent built the 3D room and wrote the shots as
JSON; the author gave notes in plain words and never moved a camera by hand.

### The blocking clip

- **H3 copies how the 3D bodies move.** Dolls with arms and a walk made stiff,
  robotic people. It did not show in 2-step drafts, only at 20 steps.
- So: no arms, hands, face or walk. Legs are one solid piece and the doll slides.
- A white nose shows the facing.
- Each person has their own flat colours, like their real clothes, and their
  real hair shape. Parts of the room are colour-coded too.
- Held props float in front of the doll. Without them H3 forgets who has what.
- The camera has handheld sway (the first demo: 2-5 % of the picture), because
  H3 copies a perfectly smooth camera as well.
- Flat colours only. A textured room made H3 copy the 3D look.
- 24 fps, exactly the scene's length, 640x352.
- One continuous moment per scene. A cut changes the camera and nothing else.
- Two similar objects (two balls) need clearly different places, or they merge.

### The prompt

- Says what `<Video 1>` is for, and that its colours are only labels.
- Maps each doll to a picture: "the stand-in with yellow hair, a red upper body
  and a black skirt is the woman of `<Picture 1>`".
- Says each doll becomes a whole real person with arms, hands and feet, and that
  a floating prop is in that person's hands.
- Gives **every visible person their own movement** in every shot: walk, weight,
  each hand, how a thing is held. "They dance" makes everyone dance the same.
- Names each person's picture in every shot. Sung lines have start and end times.
- Says what to show, not what to avoid.

### Pictures

- Character sheet: large face, then full-body front, side and back.
- The singer's sheet has grey circles over the small faces, so H3 does not copy
  a badly drawn tiny face, plus a separate close-up from three angles.
- Two people can share one sheet to save a slot. The same person in two
  different sheets can appear twice (a labelled face close-up is the exception).
- Two or three props can share a picture.

### Rendering

| Stage | HQ | Low VRAM (made for 12-16 GB) |
|---|---|---|
| Model | Singularity ref2va Pruned v1.3 int8 | same |
| Pass 1 | 1280x704, 20 steps, `res_multistep`/`simple`, no LoRA | 4 steps, `lcm`, DMAD LoRA |
| Pass 2 | 1.5x causal latent upsampler, 4 steps, denoise 0.30, 8-step 768p Turbo LoRA, 8 s windows with 1.6 s overlap | 2 steps, denoise 0.20, 2K refiner LoRA, 5 s windows |
| Face pass | 1024x1024 crop, 4 steps, denoise 0.30, Turbo LoRA | same, 5 s windows |

- The blocking clip goes into pass 1 only.
- The demo also used CodecOPSD with its LoRA and Spark Attention (20 % keep) for
  speed, and turned Self-Refine off. These are not in the shared workflow files.
- Per 8-15 s scene on the 5090: 14 min + 12.5 min + 6 min, about 33 min.
- The low-VRAM file has only been run on a 5090 by its author.

### The face pass

Finds every face, compares it with the chosen person's pictures (SFace, about
0.35 and up is a match), follows it with a smoothed square, redraws the square
with H3 and the person's pictures, and pastes only that person back. One person
per run. It keeps both versions, because it can go wrong on sideways or
upside-down faces, extreme close-ups, hands over the face, and faces that were
already large. Raising the denoise makes the face stop matching body and lips.

## What this means for Soran't

As of 0.45.4 (`60298da`), in the order worth trying.

### 1. Direct every visible person (small)

`minimax-common.ts:2702` tells the director to direct performance "when it helps
communicate the scene". Ask instead for each visible person's own hands, weight,
gaze and reaction in every shot, within the existing length limits.

**Check:** crowded scenes do not lose dialogue or grow past the word target.

### 2. A "blocking" choice for a reference clip (medium, biggest win)

Reference to Video takes a clip already, and `VIDEO_KEEP_MODES`
(`minimax-common.ts:974`) has "Motion and camera". It is the opposite of what a
blocking clip needs:

- The clip block says not to carry over the clip's shot structure, edit or camera
  moves unless the text asks for exactly that. Blocking needs all three.
- "Motion" transfers how a body moves. From a doll, only position, path and
  facing should transfer.

A new `blocking` mode would need:

- its own director text, replacing that block: clip = camera, cuts, positions,
  facing, props; colours are labels; every doll becomes a whole person
- a doll-to-picture mapping, and cut times taken from the plan
- a smaller clip. `REF_MAX_MEGAPIXELS` is 0.5 (`minimax-h3-ref.ts`). 640x352 is
  0.23 MP, so at 1 MP output the clip adds about 23 % to the sequence, not 50 %
- the clip's sound left off, as it is by default

### 3. More than one shot per Music video scene (medium)

The demo averages 3-4 shots per 8-15 s scene, all of one moment. `SHOT_WRITER`
(`music-video.ts:89`) asks for one action and at most one camera move per 4-9 s
scene, and the planner words every place afresh. Multi-scene already has
"Cut to:" with up to 3 shots (`MAX_SHOTS_PER_SCENE`); Music video could share it.

Note that the director says to move the camera rather than cut when only the
angle changes (`minimax-common.ts:2560`). Multi-camera coverage needs an
exception for that rule.

### 4. Refine and face passes (large)

Upscale (RTX VSR, SeedVR2) sharpens a finished clip. Neither uses the
character's pictures, so a small wrong face stays wrong. Try them separately:

1. the 1.5x latent upsampler plus 4 steps at 0.30
2. the face pass for one chosen person, always keeping the normal version

Character swap's tracking and per-shot choice of person may be reusable. New
node packs, models and licences need checking before they become requirements.

### 5. Reference pictures (small)

- Offer a character sheet from **Create one**: large face, front, side, back.
- Tip: don't put the same person in two pictures without saying so.
- There are 4 picture slots; the demo used up to 6. Combined sheets avoid needing more.

### 6. 3D plan inside the app (large, only if the test says so)

Plan, then a 3D preview to approve or correct in words, then render. Fixing a
shot in 3D is far cheaper than after a render.

## Automating the 3D part

A 3D world model is the wrong tool: the clip should be flat, untextured and
directed. [HY-World 2.0](https://github.com/Tencent-Hunyuan/HY-World-2.0) makes
real, detailed worlds from text, but no actors, cuts or props in hands.

What fits is a language model writing scene JSON and a small Three.js renderer.
Related work, all looked at but not run:

- [Scene Camera Action](https://github.com/arturitu/ComfyUI-scene-camera-action):
  staging nodes for H3 reference video. Its `stage-builder` skill has good
  coordinate and scale rules. Actors are recorded by hand and have a walk.
- [IAMCCS H3 Previs](https://github.com/IAMCCS/IAMCCS-nodes) (GPL-3.0): feeds a
  finished blockout to H3 as **depth** through the Fun Union control patch. An
  alternative to `<Video 1>` worth comparing later.
- [SceneCraft](https://arxiv.org/abs/2403.01248): a model writes a Blender scene,
  looks at the render and corrects it.

Prototype: `~/sorant-blocking` (outside this repo).

## The test

Same scene, pictures, seed and settings; three prompts (two people talking, a
prop handed over, a group of four with cuts):

- **A**: the plain idea through today's director
- **B**: the planned prompt (shots, positions and movement for each person), no clip
- **C**: B plus the automatic blocking clip

A to B is what the planning is worth; B to C is what the 3D clip adds.

**Status 2026-12-29:** the prompt-to-clip half works. Claude Opus planned all
three scenes with no hand edits, in 2 to 5 rounds (2 to 4.5 minutes each). Code
checks the geometry (framing, hidden heads, overlaps, hand-over distance), then
the model reviews its own stills. No local model tried yet.

**First renders, 2026-12-29** (bowling hand-over, 226 frames, 0.6 MP, 8-step
Turbo, one seed, 3090; judged from stills, not blind):

| | A | B | C |
|---|---|---|---|
| Cuts (planned 2.3 / 4.3 / 7.0 s) | one, at 6.0 | 2.3 / 4.2 / 6.7 | 2.3 / 4.0 / 6.5 |
| Story | gentle hand-over, leaves down the lanes | as planned | as planned |
| Room layout | n/a | snack bar behind Cal in shots 2, 3 and 4 | as built: lanes behind him in 2 and 4, snack bar in 3 |
| Opening wide shot | medium shot, Nina slides in | people closer than planned | matches the clip's framing and distance |
| ComfyUI time | 412 s (with director) | 344 s | 592 s (with a cold model load) |

- Planning gives most of the gain (A to B). The clip adds camera placement and a
  room that stays consistent between angles (B to C). It did not improve cut times.
- No doll look or stiffness seen in C's stills. Not yet checked at 20 steps.
- H3's reference node takes up to 9 pictures; 4 is our own limit.

**Second scene, 2026-12-29** (birthday party, 4 people, 5 shots, 294 frames, same
settings, one seed, judged from stills, B and C only):

| | B | C |
|---|---|---|
| Cuts (planned 3.0 / 5.6 / 8.0 / 10.0 s) | 3.0 / 5.6 / 7.9 / 10.1 | 2.8 / 5.4 / 7.8 / 9.6 |
| Left-to-right order | two people swapped in every shot | as planned |
| Who is in shots 4 and 5 | one person who should be out of frame stays in | as planned |
| Prop theft | hand reaches the cherry, still on the cake in the stills | cherry seen lifted, cake left bare |
| ComfyUI time | 552 s | 923 s (+67%) |

- With four people the clip clearly earns its place: positions, who is in frame and
  the prop all followed it. With two people the prompt alone nearly managed.
- Cuts came 0.2-0.4 s early with the clip in both scenes; the prompt alone was closer.
- C's flaws: garbled lettering on the banner, one head cut off by the frame in shot 4.
- Faces from character pictures stayed recognisable in both; the clip did not hurt them.

Score positions, cut times, who holds what, natural movement, likeness and
render time. Run at 8-step Turbo and again at about 20 steps without it, since
quick settings hid the stiffness for the demo's author.
