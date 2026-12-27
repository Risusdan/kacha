# Voice Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user adjusts the voice of a reel on the review page in steps (去雜音, 拉近大小聲, 清晰度, 音量), hears the result there, and gets the same sound in the finished reel.

**Architecture:** `edit.json` gets an optional `voice` object. `voice.py` splits in two: `shape_voice` works on the whole source sound (its tone never depends on the cuts) and `level_voice` brings a sound to the target loudness under the peak limit. The render shapes, cuts, then levels; the review page plays a copy of the review video whose sound is shaped and levelled whole. The review server makes that copy in a worker thread, and the page swaps the video's source when it is ready.

**Tech Stack:** Python 3.12, ffmpeg (`afftdn`, `agate`, `acompressor`, `equalizer`, `alimiter`, `ebur128`), numpy and soundfile, plain JS modules, pytest and `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-23-voice-settings-design.md`

## Global Constraints

- `voice`: `{"denoise": "off"|"light"|"mid", "even": "off"|"mid"|"strong", "clarity": "off"|"some"|"more", "loudness": "standard"|"louder"}`; the object and each key are optional; `edit.json` `version` stays 1.
- Defaults: `mid`, `off`, `off`, `standard`. They live in one place (`voice_settings.DEFAULTS`), because the user may still change them by ear.
- Low cut 80 Hz; base level -26.5 LUFS; level before the compressor -20 LUFS; targets -14 and -11.5 LUFS, reached within 0.5 LU; limiter at -2 dB, at 192 kHz; true peak of the AAC in the reel at most -1 dBTP.
- Page copy, word for word, as in section 7 of the spec. All of it but the texts of the states comes from the server (`page_data`), so Python holds the labels once.
- Claude never changes `voice` unasked, and never says how a sound sounds.
- `studio/inbox/` is read-only; test001 is only read, and tried on the copy in the scratchpad. No footage, script or transcript goes into git; example sentences are made up.
- Commits: Conventional Commits, no attribution lines. No recursive delete: old sound files are removed one by one, by name.

## Review Focus

- The user presses three options within a second: only the last sound is finished, and the page ends on it (Tasks 4 and 5).
- Two review servers on the same project (a page left open and a new one) make the same sound at the same moment: neither writes into the other's part file (Task 4).
- The user listens to 原音 and presses an option: the page goes back to the treated sound, so that they hear what they chose (Task 7).
- The video is paused, at 0.5×, or inside a clip that stops by itself when the sound changes: place, speed, pause and stop point stay (Task 7).
- Claude changes `voice` from the chat while the page is open, with nothing pressed on the page (Tasks 5 and 7).

## File Structure

- `pipeline/voice_settings.py` (new): the items, options, labels, hints and defaults; reading them from an edit. No ffmpeg.
- `pipeline/voice.py`: `shape_voice`, `level_voice`.
- `pipeline/edit.py`: checks `voice`.
- `pipeline/render.py`, `pipeline/project.py`: the new order, 24-bit `cut.wav`, `render` version 4.
- `pipeline/review_voice.py` (new): the sound id, and the review video with the treated sound.
- `pipeline/review_actions.py`, `review_data.py`, `review_server.py`: the change, the page data, the worker, the route.
- `pipeline/review_page/sound.js` (new): the card and the swap of the sound; `review.js`, `shared.js`, `index.html`, `review.css` connect it.
- `pipeline/storyboard.py`: one line in the summary.

---

### Task 1: `voice` in edit.json

**Files:** Create `pipeline/voice_settings.py`, `tests/test_voice_settings.py`; Modify `pipeline/edit.py`; Test `tests/test_edit.py`.

**Interfaces — Produces:**
- `ITEMS: tuple[Item, ...]`, `Item(key, label, hint, options)` with `options: tuple[tuple[value, label], ...]`, in the order and with the labels and hints of spec sections 4 and 7.1.
- `DEFAULTS: dict[str, str]`.
- `voice_settings(edit: dict) -> dict[str, str]`: all four keys, defaults filled in; malformed entries give the default (it never raises, like `caption_texts`).
- `voice_text(settings: dict[str, str]) -> str`: `"預設"`, or the items that differ, e.g. `"拉近大小聲 中、清晰度 加一點"`.

- [ ] **Step 1: Failing tests.** `voice_settings` on no `voice`, `{}`, one key, all four, a list, an unknown value; `voice_text` on the defaults, one and two differences; every default is one of its item's options. `validate_edit`, parametrised with exact errors:

| `voice` | error |
|---|---|
| absent, `{}`, `{"even": "mid"}`, all four | none |
| `[]` | `voice: must be an object, got an array` |
| `{"bass": "mid"}` | `voice.bass: unknown key` |
| `{"even": "light"}`, `{"even": 2}` | the message `_check_choice` gives for `voice.even` |

- [ ] **Step 2:** `uv run pytest tests/test_voice_settings.py tests/test_edit.py -q`: they fail (no module; `voice: unknown key`).
- [ ] **Step 3: Implement**; add `voice` to `OPTIONAL_KEYS`; update the docstring of `edit.py`.
- [ ] **Step 4:** the same command passes.
- [ ] **Step 5: Commit** `feat(edit): accept voice settings`

### Task 2: Shape and level the voice

**Files:** Modify `pipeline/voice.py`; Test `tests/test_voice.py`.

**Interfaces — Produces** (`treat_voice`, `voice_gain_db` and `VOICE_FILTERS` go; Task 3 moves their one caller):
- `shape_voice(src_wav: Path, out_wav: Path, settings: dict[str, str], log: Path) -> None`: steps 1–5 of spec section 6; 32-bit float, the rate, channels and exact number of samples of `src_wav`, every sound where it was.
- `level_voice(src_wav: Path, out_wav: Path, settings: dict[str, str], log: Path, aac_bitrate: int | None = None) -> dict`: steps 6–7; 24-bit PCM, same length. Returns `gain_db`, `loudness_out_lufs`, `limit_db`. With `aac_bitrate` it also encodes the result, measures the true peak, and while that is over -1 dBTP writes again with the limiter lowered by the excess plus 0.1 dB, at most 3 times in all; then `PipelineError("the voice peaks over -1 dBTP after encoding", log=…)`.

Fixed values:

| setting | filters |
|---|---|
| `denoise` | `light`: `afftdn=nr=6:nf=-35`, `equalizer=f=250:t=o:w=1:g=-1,highshelf=f=2500:g=1.5`; `mid`: today's `DENOISE` and `EQUALIZER`; `off`: none |
| `even` | `agate=threshold=-38dB:ratio=2:range=0.3:attack=10:release=250:knee=6:detection=rms`, then `acompressor=attack=8:release=120:knee=6:detection=rms` with `mid`: `threshold=-26dB:ratio=3`, `strong`: `threshold=-30dB:ratio=5` |
| `clarity` | `equalizer=f=3500:t=o:w=1.5` with `some`: `g=3`, `more`: `g=5` |

  Limits on the gains, so that a nearly silent source is not raised to noise: to the base level at most 17.5 dB, before the compressor at most 10 dB, in `level_voice` at most 24 dB; none at all at -70 LUFS or less. The delay of `afftdn` (`DENOISE_DELAY_S`) is taken back as today, and only where it runs. After the 192 kHz limiter the sound is padded or cut to the length of the source.

- [ ] **Step 1: Failing tests** on the fixture speech (keep the existing ones that still apply, moved to the two functions):
  - `test_the_default_filters_are_the_chain_the_user_chose_by_ear`: the default settings use exactly `highpass=f=80`, `afftdn=nr=12:nf=-35`, `equalizer=f=250:t=o:w=1:g=-2,highshelf=f=2500:g=3`, and no gate, compressor or clarity.
  - all 54 combinations build their filter text without a repeated or missing part (no ffmpeg); through ffmpeg run the default, each other option alone, and `off/strong/more/louder`: same length, `lag_s` within 2 ms, loudness within 0.5 LU of the target, true peak of the WAV at most -1.9 dBTP.
  - the same speech at +6 and -10 dB: the levels of the 400 ms windows of the shaped results are within 0.5 dB.
  - speech whose second half is 12 dB quieter: with `even` `mid` the halves are at least 3 dB closer than with `off`, and `strong` is not further apart than `mid`.
  - speech with steady low noise: the pauses are quieter with `light` than `off`, and with `mid` than `light`; the 3–4 kHz band is louder with each step of `clarity`.
  - silence stays silent for every option; a 0.3 s file works; mono and stereo work.
  - with a limiter that a stand-in measurement calls 0.6 dB too hot, the second write uses a limit 0.7 dB lower; three hot ones raise the error and leave no `out_wav`.
  - a failed ffmpeg run names its log and leaves no output, for both functions.
- [ ] **Step 2:** `uv run pytest tests/test_voice.py -q`: the new ones fail (`cannot import name 'shape_voice'`).
- [ ] **Step 3: Implement**; rewrite the module docstring (what was chosen by ear, what was measured, why the level comes first).
- [ ] **Step 4:** the same command passes.
- [ ] **Step 5: Commit** together with Task 3, so that no commit has a render that does not import.

### Task 3: The render uses the settings

**Files:** Modify `pipeline/render.py`, `pipeline/project.py`; Test `tests/test_render.py`, `tests/test_project.py`.

**Interfaces — Consumes:** `voice_settings`, `shape_voice`, `level_voice(…, aac_bitrate=AUDIO_BITRATE)`. **Produces:** `cut_audio(…, subtype: str = "PCM_16")`, called with `PCM_24` for the reel; `FORMAT_VERSIONS["render"] == 4`.

- [ ] **Step 1: Failing tests:**
  - `_make` calls shape on `work/audio48k.wav` → `work/render/shaped.wav`, cut on that → `cut.wav` (24-bit), level → `voice.wav`; `shaped.wav` is removed when the render ends, however it ends.
  - with `voice` `{"loudness": "louder"}` the final is at -11.5 LUFS within 1 LU and at most -1 dBTP; the existing test at -14 still passes.
  - the settings of the edit reach both functions.
  - changing `voice` after the approval: `render` refuses with "gate1 not approved for the current storyboard".
  - `FORMAT_VERSIONS` is `{"transcribe": 2, "trim": 2, "render": 4}`; a project rendered with version 3 renders again and `gate1_ok` stays true.
- [ ] **Step 2:** `uv run pytest tests/test_render.py tests/test_project.py -q -k "voice or lufs or FORMAT or version or make"`: the new ones fail.
- [ ] **Step 3: Implement**; update the docstrings of `render.py` and the comment at `FORMAT_VERSIONS`.
- [ ] **Step 4:** `tests/test_voice.py`, `tests/test_render.py` and `tests/test_project.py` pass, in three runs at the same time.
- [ ] **Step 5: Commit** `feat(render): treat the voice as the edit's settings say`

### Task 4: The review video with the treated sound

**Files:** Create `pipeline/review_voice.py`, `tests/test_review_voice.py`.

**Interfaces — Produces:**
- `sound_id(p: Project, settings: dict[str, str]) -> str`: 16 hex digits of a sha256 over the settings, `voice.VOICE_VERSION` (a new constant, 1) and the size and mtime_ns of `work/audio48k.wav` and `work/review.mp4`.
- `sound_path(p: Project, sound: str) -> Path`: `work/review-voice/<sound>.mp4`.
- `make_sound(p: Project, settings: dict[str, str], wanted: Callable[[], bool] = lambda: True) -> Path | None`: shapes and levels the whole `audio48k.wav`, then joins it with the picture of `review.mp4` (`-c:v copy`, AAC 96k, `+faststart`). It asks `wanted()` before each of the three steps and returns None, leaving no new file, once that is False. An existing file is returned as it is, with its mtime set to now. Temp files have a random name of their own in the same folder and go however it ends. Then it removes, by name, every `<16 hex>.mp4` of the folder but the two newest.

- [ ] **Step 1: Failing tests:** the id changes with each setting and each file, and not with the time; the file has the video packets of `review.mp4` unchanged and its length within one frame; the sound is at the target within 0.5 LU; a second call runs no ffmpeg; `wanted` turning False after the first step gives None and an empty folder; a failing step raises `PipelineError`, leaves no temp file and keeps the earlier sounds; the third sound removes only the oldest; a file with another name in the folder stays; two calls at the same time in two threads both return the path, and the file plays.
  - `test_the_page_and_the_reel_have_the_same_sound`: for the default and for `mid/mid/some/standard`, take the levels of the 400 ms windows above -45 dB in the kept stretches of the page's sound and in `voice.wav` of the render. Their mean difference is at most 1 dB (each is levelled within 0.5 LU), and with that mean taken off no window differs by more than 0.5 dB (the tone is the same).
- [ ] **Step 2:** `uv run pytest tests/test_review_voice.py -q`: fails (no module).
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** the same command passes.
- [ ] **Step 5: Commit** `feat(review): make the review video with the treated voice`

### Task 5: The change, the page data and the server

**Files:** Modify `pipeline/review_actions.py`, `pipeline/review_data.py`, `pipeline/review_server.py`, `tests/conftest.py`; Test `tests/test_review_actions.py`, `tests/test_review_data.py`, `tests/test_review_server.py`.

**Interfaces — Produces:**
- Changes `{"type": "voice", "item": key, "value": value}` and `{"type": "voice", "reset": true}`; `set_voice(edit, item, value) -> dict` writes only that key, `reset_voice(edit) -> dict` drops `voice`. An unknown item or value is refused with `REFUSED_TEXT`.
- `page_data()["voice"]`: `{"items": [{"key", "label", "hint", "options": [{"value", "label"}]}], "value": {…}, "is_default": bool, "text": str}`.
- `GET /api/state` and `/api/data` gain `"sound": {"id": str, "ready": bool, "failed": bool}`: the sound of the current edit.
- `GET /media/voice/<16 hex>.mp4` with byte ranges; anything else under that path is 404, and no part of a request is joined to a path but such a name.
- `ReviewServer(…, sound: Callable = make_sound)`; `ensure_sound()` starts the worker when the current sound is not ready, not failed and not being made. `change` calls it after a change that lands; so does every `/api/state` and `/api/data` while the state is `editing` or `failed`.
- `VOICE_BUSY_TEXT = "正在換聲音，好了才能輸出。"`: `approve` is refused with 423 while the current sound is neither ready nor failed.

The worker is one thread. It makes the sound of the edit as it is now, with `wanted` false once the edit asks for another sound or `closed` is set, and starts over until the current sound is ready or failed. It takes neither `change_lock` nor the project's lock. A failure goes to `work/review.log` in English, and that id is not tried again while this server runs. `stop()` waits for the worker. `serve_review` makes the first sound before it announces the page; a failure there is logged and the page still opens.

- [ ] **Step 1: Failing tests** with a stand-in `sound` (an autouse fixture beside `stand_in_stills`, so that no other server test runs ffmpeg):
  - the changes: set, set back to the default value, reset, reset without `voice`, unknown item and value, old version (409), while the job runs and after the approval (423); an undo record is left alone.
  - `page_data` for no `voice` and for two settings; the copy matches spec section 7.1 word for word.
  - state: not ready, then ready; a change of a caption does not start a new sound; Claude's write of `edit.json` followed by a poll does.
  - three changes while the first sound is held: only the first (given up) and the last are asked for.
  - a failing sound: `failed` true, logged once, not tried again, an approval is allowed; another option is tried.
  - approve while a sound is made: 423 with the text, and no job.
  - the route: 200, 206, 403 without the key, 404 for a missing id, a short id, `../` and an uppercase id.
  - `stop()` during a sound returns after the worker ended.
- [ ] **Step 2:** run the three test files at the same time: the new tests fail.
- [ ] **Step 3: Implement**; update the three module docstrings.
- [ ] **Step 4:** the three files pass.
- [ ] **Step 5: Commit** `feat(review): change the voice settings on the review server`

### Task 6: The storyboard names the settings

**Files:** Modify `pipeline/storyboard.py`; Test `tests/test_storyboard.py`.

- [ ] **Step 1: Failing test:** the summary has `("聲音", voice_text(…))` after `重點字`, in the page and in `storyboard.md`: `預設`, and `拉近大小聲 中、清晰度 加一點`.
- [ ] **Step 2:** `uv run pytest tests/test_storyboard.py -q -k "summary or figures or voice"`: fails.
- [ ] **Step 3: Implement** in `_Plan` and `_figures`; update the docstring.
- [ ] **Step 4:** the whole file passes.
- [ ] **Step 5: Commit** `feat(storyboard): show the voice settings`

### Task 7: The page

**Files:** Create `pipeline/review_page/sound.js`; Modify `review.js`, `shared.js`, `index.html`, `review.css`, `pipeline/review_server.py` (the route of the module), `tests/js/fake_browser.mjs` (a video whose `src` resets time and speed and fires `loadedmetadata`); Test `tests/js/review_page.test.mjs`, `tests/test_review_page.py`.

**Interfaces — Consumes:** `data.voice`, `status.sound`, `sendChange`. **Produces** (`sound.js`):
- `connectSound({ closePop, sendChange })`, `toggleSoundCard()`, `closeSoundCard()`, `renderSound()`.
- `applySound(sound)`: called with the `sound` of every status; swaps the source when its id is ready and is not the one that plays.
- `soundPending() -> boolean`, `soundUnheard() -> boolean`: for the confirm dialog.

Behaviour:
- `index.html` gives the video no `src`; the first status sets it: the treated sound, or `media/review.mp4` when it failed.
- A swap keeps `currentTime`, `playbackRate`, playing or paused, and `page.stopAtReel`. Between setting `src` and `loadedmetadata`, `tick` does nothing, so the caption and the playhead do not jump to 0. A second swap during the first keeps the place of the first.
- Pressing an option sends the change, turns 原音 off, and shows `正在換聲音…` until the new sound plays; the old one goes on. While a sound is pending, the poll comes every 1000 ms instead of 3000.
- 原音 is a toggle (`aria-pressed`) and is off after a reload. 回到預設 is disabled at the defaults. The card is disabled where `canChange()` is false, 原音 is not.
- The card closes on Escape, on a press outside, and on 聲音 again; opening it closes an open popover, and the other way round. Options are `button`s with `aria-pressed` inside a labelled group.
- The confirm dialog gets the line `聲音：` + `data.voice.text`. While `soundPending()`, `confirm-go` is disabled with `正在換聲音，好了才能輸出` beside it, and becomes enabled when the sound plays. After a failure: `你還沒聽過這個聲音設定。`

- [ ] **Step 1: Failing tests**, one for each line above, and the five of Review Focus that name this task.
- [ ] **Step 2:** `node --test tests/js/*.test.mjs`: the new ones fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** the JS tests and `uv run pytest tests/test_review_page.py -q` pass.
- [ ] **Step 5: Commit** `feat(review): adjust the voice on the review page`

### Task 8: Documents and skills

**Files:** Modify `FEATURE.md` (the feature with （0.4.0）; the wish leaves the list), `README.md`, `CLAUDE.md` (the list of design documents), `.claude/skills/reel/SKILL.md` (the paragraph on sound that says it takes a change of the program), `.claude/skills/storyboard/SKILL.md` (`voice`: what the user says → which item; only when asked; never say how it sounds), `docs/superpowers/specs/2026-11-11-reels-workflow-design.md` section 8.7.

- [ ] **Step 1:** Write them. Reader-facing text uses plain words and names no development machine.
- [ ] **Step 2:** `uv run pytest tests/test_docs.py -q` passes.
- [ ] **Step 3: Commit** `docs: explain the voice settings`

### Task 9: Try it for real

- [ ] **Step 1:** The whole suite, in parts at the same time (Python as in the last branch, JS beside it). Expected: all pass.
- [ ] **Step 2:** On the copy of test001: open the page in a real browser, press every option once and 原音, and check after each that the video plays the new file, at the same place, within 15 s. Record the time of a change.
- [ ] **Step 3:** Render the copy with the default and with `off/strong/more/louder`: loudness and true peak of `final.mp4` meet the constraints, and the sound of the page and the reel agree as in Task 4.
- [ ] **Step 4:** Check that the original test001 is unchanged (checksums), and stop the servers that were started.
- [ ] **Step 5:** Final review of the branch by one fresh reviewer; fix what matters, test first.
- [ ] **Step 6:** The user listens on the page and settles the defaults, the values of steps 3–5 and whether 強 stays. Apply their answers (test first) and run the suite again.
- [ ] **Step 7:** Ask for the merge and the version, `0.4.0`. The version commit comes last.
