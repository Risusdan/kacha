# Caption Highlight Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user marks words of a caption on the review page (劃重點), and the reel shows them 1.5 times as big and yellow, with the rest of the caption where it was.

**Architecture:** `edit.json` gets `captions.highlights` (position plus text, checked by `validate`). `captions.py` carries a per-character flag through line breaking, so widths count the enlarged size, and gives each `Piece` a `big` field; the ASS writer, the review page and the storyboard all read that field. The page sends a new `highlight` change; a change of the caption text moves the highlights along.

**Tech Stack:** Python 3.12, fontTools, libass through ffmpeg, plain JS modules for the review page, pytest and `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-22-caption-highlight-design.md`

## Global Constraints

- `captions.highlights`: `{sentence id: [{"char": int, "text": str}, …]}`, optional; `edit.json` `version` stays 1.
- `styles/default/style.json` `captions.highlight_scale`: `1.5`. Colour: the existing `captions.highlight` (`#FFD400`). Outline: unchanged (4 px).
- `line` mode: a highlighted piece is always yellow. `word` mode: it is only bigger; its colour follows the karaoke as the others' does.
- The baseline of the line does not move: a line with a big piece starts `ascent_em * size_px * (scale - 1)` higher (32.48 px).
- A reel without highlights gets the same `captions.ass`, byte for byte, as before this change.
- Positions are Unicode code points of the caption text (`captions.text` when the sentence has one, else its `text`), in Python and in JS.
- Page copy, word for word: `劃重點`, `取消重點`, `從這裡播放`, `一次劃一句，請只選同一句裡的字`, `存了之後，「…」的重點會拿掉`, footer `重點字（拖曳選字，按「劃重點」）`.
- Claude never picks highlights by itself.
- Example sentences in tests and docs are made up. Commits: Conventional Commits, no attribution lines.
- All code work happens in a worktree; test001 is only read, and tried on a copy in the scratchpad.

## Review Focus

- A character outside the BMP (`𠮷`) before the highlight: the page counts code points, so the highlight lands on the pressed word, not one to the left (Task 5).
- A pause label, an extra-speech mark or a decision's number badge between the first and the last selected character: they are not caption text and must not shift the position (Task 5).
- A selection dragged from right to left, and one made by a double click, give the same highlight as left to right (Task 5).
- The same word twice in a sentence, and the caption edit takes one of them away: the highlight stays on the word that was marked, or goes if that is the one removed (Task 4).
- The whole of a long sentence highlighted: every line is big and still inside the pixel limit (Task 2).

## File Structure

- `pipeline/edit.py`: reads (`highlight_ranges`) and validates `captions.highlights`.
- `pipeline/highlights.py` (new): pure functions on ranges: `normalised`, `without`, `moved`.
- `pipeline/captions.py`: `Piece.big`, scaled widths, the ASS tags, `highlight_rise_px`, `shown_chars`.
- `pipeline/style.py`, `styles/default/style.json`: the scale and its check.
- `pipeline/review_actions.py`, `review_server.py`, `review_data.py`: the change, the preview, the page data.
- `pipeline/review_page/logic.js` (pure selection maths), `review.js`, `editor.js`, `review.css`, `index.html`.
- `pipeline/storyboard.py`: the marks and the count.

---

### Task 1: `captions.highlights` in edit.json

**Files:** Modify `pipeline/edit.py`, `pipeline/captions.py`; Test `tests/test_edit.py`.

**Interfaces — Produces:**
- `captions.shown_chars(text: str) -> frozenset[int]`: the indexes whose character can show: not of a Markdown mark, and `_kind` neither `space` nor `sep`.
- `edit.highlight_ranges(edit: dict, sid: str) -> list[tuple[int, int]]`: `(char, char + len(text))` in order; `[]` when there is none or the entry is malformed (like `caption_texts`, it never raises).

- [ ] **Step 1: Failing tests** (sentence `s01` = `其實把亮度調低，一天可以多撐兩小時。`), one parametrised test on `validate_edit` with these entries and exact errors:

| `highlights` | error |
|---|---|
| `{"s01": [{"char": 14, "text": "兩小時"}]}` | none |
| `[]` | `captions.highlights: must be an object, got an array` |
| `{"s99": [...]}` or an unspoken sentence | `captions.highlights.s99: not a spoken sentence` |
| `{"s01": {}}` | `captions.highlights.s01: must be an array of highlights, got an object` |
| `{"s01": []}` | `captions.highlights.s01: must not be empty` |
| item without `text` / with `"size"` | `captions.highlights.s01[0].text: missing` / `captions.highlights.s01[0].size: unknown key` |
| `"char": -1`, `true`, `"14"` | `captions.highlights.s01[0].char: must be a whole number from 0, got …` |
| `"text": 3` / `""` | `captions.highlights.s01[0].text: must be a string, got a number` / `…: must not be empty` |
| `{"char": 13, "text": "兩小時"}` | `captions.highlights.s01[0]: the caption has '撐兩小' at char 13, not '兩小時'` |
| `{"char": 7, "text": "，"}` | `captions.highlights.s01[0].text: must have a character to show` |
| `char` 14 before `char` 0; 0–4 and 2–6 | `captions.highlights.s01[1]: must come after highlights[0] and not overlap it` |

  Also: two items that touch pass; a word that is there twice passes at either position; a sentence with `captions.text` is checked against that text; a highlight of a sentence that `cuts.extra` removes passes; a malformed `captions.text` gives its own error and no crash; `highlight_ranges` on good and malformed edits.
- [ ] **Step 2:** `uv run pytest tests/test_edit.py -q`: the new tests fail (`captions.highlights: unknown key`).
- [ ] **Step 3: Implement** `shown_chars`, `highlight_ranges` and `_check_highlights(highlights, captions, transcript, table, errors)`; add `highlights` to the optional keys of `captions`; update the module docstring.
- [ ] **Step 4:** the same command passes.
- [ ] **Step 5: Commit** `feat(edit): accept highlighted words in captions.highlights`

### Task 2: The scale, and line breaking with enlarged words

**Files:** Modify `styles/default/style.json`, `pipeline/style.py`, `pipeline/captions.py`; Test `tests/test_style.py`, `tests/test_captions.py`.

**Interfaces — Consumes:** `edit.highlight_ranges`. **Produces:**
- `Piece.big: bool = False`; a piece is all big or all not.
- `break_lines(text, units, font, style, highlights: Sequence[tuple[int, int]] = ()) -> list[Line]`; `build_events` passes `highlight_ranges(edit, sentence["id"])`.
- `captions.line_px(line: Line, font: Path, style: dict) -> float`: the drawn width of a line, big pieces scaled.

- [ ] **Step 1: Failing style tests:** `highlight_scale` missing, `"1.5"`, `true` or `0.9` is refused with `style <name>: captions.highlight_scale must be a number from 1`; a scale for which `bottom_px - line_height_px * highlight_scale` is above `safe_area.y0` or above the end of the animation zone (`y1`) is refused with a message that names `highlight_scale`; 1.5 on the default style passes (1113, zone end 1040). The font is not read here: it may not be downloaded yet.
- [ ] **Step 2: Failing breaking tests:**
  - for every sentence of the existing line-breaking tests, `break_lines(..., highlights=())` equals the result without the argument;
  - a 16-character clause is one line; with 3 of its characters highlighted it is two;
  - the whole of a 40-character sentence highlighted: every piece is big and `line_px` of every line is at most `safe width - 2 * outline_px`;
  - `20 本` highlighted in a clause that must break: no line ends between `20` and `本`, although a break there would be better balanced;
  - a highlight across `，`: both lines have big pieces;
  - part of a word (`Not` of `Notebook`): pieces `Not` (big) and `ebook`, with `part` `(0, 3/8)` and `(3/8, 1)`, and no break between them;
  - a highlighted address wider than a line is cut as a long word is, `split_word` set;
  - `**` marks inside a highlight do not show and the characters around them are big;
  - `"".join` of the pieces equals the text without highlights.
- [ ] **Step 3:** run both files; the new tests fail.
- [ ] **Step 4: Implement.** `_Tok` gets `big: tuple[bool, ...]`, one per character of `piece.text`; `_unit_text` returns the flags with the text (a blank made of a run takes the flag of the run's first character), `_letters` splits them. Every width is a sum over tokens in integer font units, a big character counting `round(advance * scale)`; `_Limits` holds the scale. The 16-character count is not scaled. In `_best_bounds` the cost gets one more entry right after the number of lines: breaks where the character before and the character after are both big. When a line is built, a token is cut where its flag changes, each part with its share of the unit's time, and `_merged` joins only pieces of the same `big`. Update the module docstring.
- [ ] **Step 5:** `uv run pytest tests/test_style.py tests/test_captions.py -q` passes.
- [ ] **Step 6: Commit** `feat(captions): break lines with the width of highlighted words`

### Task 3: Highlighted words in the reel

**Files:** Modify `pipeline/captions.py`; Test `tests/test_captions.py`, `tests/test_render.py`.

**Interfaces — Consumes:** `Piece.big`. **Produces:** `highlight_rise_px(style: dict, font: Path) -> float` = hhea ascent in em × `size_px` × (`highlight_scale` − 1).

- [ ] **Step 1: Failing tests:**
  - `highlight_rise_px` of the default style is `pytest.approx(32.48)`;
  - without big pieces `write_ass` writes the bytes it wrote before (compare with the literal file of an existing test);
  - `line` mode: a big piece reads `{\fs122\1c&H0000D4FF&}兩小時{\fs81\1c&H00FFFFFF&}` and the line has `\pos(540,1125.52)`, a line without one `\pos(540,1158)`;
  - `word` mode: the same `\fs` tags and no `\1c`; the `\k` values of the line still add up to its length, with part of a unit big too;
  - drawn by ffmpeg on a plain ground (as the existing pixel test does): the rows of the white ink are the same with and without a big word in the line; the yellow ink starts higher than the white; all ink with `g y ( )` highlighted ends at or above row 1248.
- [ ] **Step 2:** run; they fail.
- [ ] **Step 3: Implement** in `_dialogue` and `write_ass`; `render.py` needs no change beyond what `write_ass` reads itself.
- [ ] **Step 4:** `uv run pytest tests/test_captions.py tests/test_render.py -q` passes.
- [ ] **Step 5: Commit** `feat(captions): draw highlighted words bigger and in yellow`

### Task 4: The review page's changes on the server

**Files:** Create `pipeline/highlights.py`, `tests/test_highlights.py`; Modify `pipeline/review_actions.py`, `pipeline/review_server.py`, `pipeline/review_data.py`; Test `tests/test_review_actions.py`, `tests/test_review_server.py`, `tests/test_review_data.py`.

**Interfaces — Consumes:** `shown_chars`, `highlight_ranges`, `break_lines(..., highlights)`, `highlight_rise_px`. **Produces:**
- `highlights.Range = tuple[int, int]`
- `highlights.normalised(text: str, ranges: list[Range]) -> list[Range]`: sorted, overlapping and touching ones joined, characters that do not show taken off both ends, empty ones dropped.
- `highlights.without(text: str, ranges: list[Range], gone: Range) -> list[Range]`: normalised.
- `highlights.moved(old: str, new: str, ranges: list[Range]) -> tuple[list[Range], list[str]]`: the ranges in `new`, and the texts that are lost.
- `review_actions.set_highlight(edit, transcript, sid, start, end, on) -> dict`; an emptied list drops the sentence, an emptied object drops `highlights`.
- Change `{"type": "highlight", "sentence": str, "from": int, "to": int, "on": bool}`; `"highlight"` joins `CHANGE_TYPES`.
- `preview_caption(p, sid, text) -> dict`: `{"lines": [[{"text": str, "big": bool}, …], …], "dropped": [str, …]}`, sent as it is by `POST /api/caption-lines`.
- `GET /api/data`: `captions[].pieces[].big`; `caption_style.highlight_scale`, `caption_style.highlight_rise_px`; `sentences[].highlights` as `[[from, to], …]`.

- [ ] **Step 1: Failing tests of `highlights.py`:** join, touch, trim (`" 兩小時，"` → `兩小時`), only `，` → none; taking the middle out leaves two; `moved`: an insertion before shifts it, a replaced character drops it and names the text, an insertion inside drops it, `早起的人睡得早` with the second `早` marked and the first removed keeps the second, with the second removed loses it although the first is still there, a word moved elsewhere in the sentence is found again when its text is there exactly once among the newly typed characters, ranges that land on each other are joined.
- [ ] **Step 2: Failing tests of the actions and the server:** on, off, off for a part, on over a part of an old one; the entry written has `char` and `text` of the caption text; a caption change moves or drops highlights and `text: null` moves them back; refused and nothing written: `from >= to`, out of range, a boolean as a number, only punctuation, a removed or unknown sentence, a stale version (`VersionConflict`); the preview's `lines` equal the pieces the saved change gives and `dropped` names what saving drops, and it writes nothing; page data as listed.
- [ ] **Step 3:** run the four files; the new tests fail.
- [ ] **Step 4: Implement.** `moved` compares with `difflib.SequenceMatcher(None, old, new, autojunk=False)`: a range is kept when all its characters are in equal blocks and stay next to each other. Otherwise its text is looked for in the characters of `new` outside every equal block, and taken when it is there exactly once: never a word that was there before and was not marked. `_build` and `preview_caption` go through one helper, `_with_caption(edit, transcript, sid, text) -> tuple[dict, list[str]]`, so they cannot differ. Update the module docstrings.
- [ ] **Step 5:** `uv run pytest tests/test_highlights.py tests/test_review_actions.py tests/test_review_server.py tests/test_review_data.py -q` passes.
- [ ] **Step 6: Commit** `feat(review): add and remove highlights through the review server`

### Task 5: Marking on the page

**Files:** Modify `pipeline/review_page/{logic.js,review.js,editor.js,review.css,index.html}`, `tests/js/fake_browser.mjs`; Test `tests/js/logic.test.mjs`, `tests/js/review_page.test.mjs`, `tests/test_review_page.py`.

**Interfaces — Consumes:** the page data, change and preview of Task 4. **Produces** in `logic.js` (positions are code points):
- `snapRange(text, from, to) -> [from, to] | null`: takes in the whole of a word or number it touches (`[A-Za-z0-9]+(?:[.,:][A-Za-z0-9]+)*`), drops spaces and `，、；：。,;:.` at both ends; null when nothing is left.
- `isHighlighted(ranges, from, to) -> boolean`: every character is in a range.
- `rangeAt(ranges, index) -> [from, to] | null`.
- `highlightRuns(text, from, ranges) -> [{ text, from, big }]`: a token's text cut where the highlight changes.

- [ ] **Step 1: Failing logic tests:** each function; `Not` of `Notebook` → the word; `5` of `1,500` → `1,500`; `𠮷` before the word; only `，` → null; a CJK character next to a word is not taken in.
- [ ] **Step 2: Failing page tests** (the fake browser gets a `getSelection` a test can set):
  - a selection in one sentence shows 劃重點, and pressing it sends the change with the right `from` and `to`; the same selection backwards sends the same;
  - with a pause label, an extra-speech mark and a number badge inside the selection, the positions are still those of the caption text;
  - all of it highlighted: 取消重點, sent with `on: false`; part of it: 劃重點;
  - two sentences: the hint and no button; a selection outside the transcript: nothing;
  - the click that ends a drag neither plays nor opens another card;
  - a press on a yellow word opens the card with 取消重點 (sends the whole range, `on: false`) and 從這裡播放; in a candidate's mark it opens the candidate's card; in a sentence with recognised text it opens the highlight's card;
  - the buttons are off when `canChange()` is false; a load of new data closes the card;
  - the caption over the video: a big piece has `size_px * highlight_scale` scaled and the highlight colour in `line` mode, `color` until spoken in `word` mode; the box is `highlight_rise_px` higher only while such a line shows;
  - the editor shows its lines from pieces, and 存了之後，「兩小時」的重點會拿掉 when `dropped` is not empty.
- [ ] **Step 3:** `node --test tests/js/*.test.mjs`: the new tests fail.
- [ ] **Step 4: Implement.** Caption text in the transcript goes into spans with `data-from` (one per run of `highlightRuns`), also inside a candidate's mark; labels and badges have none, so a selection is read from those spans only. Listen for `mouseup` on the document. `.hl { background: #ffe45c; font-weight: 700; }`. Footer swatch as in the constraints.
- [ ] **Step 5:** the node tests and `uv run pytest tests/test_review_page.py -q` pass.
- [ ] **Step 6: Commit** `feat(review): mark highlighted words on the transcript`

### Task 6: The storyboard

**Files:** Modify `pipeline/storyboard.py`; Test `tests/test_storyboard.py`.

- [ ] **Step 1: Failing tests:** on the page a big piece is `<b class="hl">兩小時</b>` in the 字幕 cell, in `storyboard.md` `**兩小時**`; text around it is escaped as before; the summary has `重點字` after `動畫` with `2 處`, `0 處` without any, highlights of removed sentences not counted; without highlights the 字幕 cells are as before; `approve` is refused after a highlight changed until `storyboard` runs again.
- [ ] **Step 2:** run; they fail.
- [ ] **Step 3: Implement:** `_Sentence.lines` holds the `Line`s instead of their texts, so both writers see the pieces.
- [ ] **Step 4:** `uv run pytest tests/test_storyboard.py -q` passes.
- [ ] **Step 5: Commit** `feat(storyboard): show highlighted words`

### Task 7: Skills and docs

**Files:** Modify `.claude/skills/storyboard/SKILL.md`, `.claude/skills/reel/SKILL.md`, `CLAUDE.md`, `README.md`, `docs/features.md`, `FEATURE.md`; Test `tests/test_docs.py`.

- [ ] **Step 1: Failing doc tests:** the storyboard skill has a heading `captions.highlights` and an example that `validate_edit` accepts for the sentence it names; both skills say Claude does not pick highlights itself; `FEATURE.md` has 劃重點 under 已完成 and no longer under 待開發.
- [ ] **Step 2: Write the docs** (spec sections 8 and 10): the storyboard skill how to write it, how to find `char`, when to ask, and to realign it with `captions.text`; the reel skill what the page can change, the sentences a user may say, and `captions.highlights` in the list of keys to check after `transcribe` ran again; `CLAUDE.md` the spec in its list of design docs; README and `docs/features.md` in plain words for readers.
- [ ] **Step 3:** `uv run pytest tests/test_docs.py -q` passes.
- [ ] **Step 4: Commit** `docs: explain highlighting words in captions`

### Task 8: Check on real footage

- [ ] **Step 1:** `uv run pytest -q` and `node --test tests/js/*.test.mjs`: all pass.
- [ ] **Step 2:** Copy test001 into a studio in the scratchpad (`cp -c -R`), with `REELS_STUDIO` and `TMPDIR` pointing there. Open `pipeline review --no-browser` and drive it with headless Chrome through DevTools: drag over a word, press 劃重點, take it off by a press on it, drag backwards, edit a caption with a highlight. Read `edit.json` after each.
- [ ] **Step 3:** In the copy, `storyboard`, `approve` and `render` with a few highlights in `line` mode. Put a frame of `out/final.mp4` beside the review page at the same moment: same words big and yellow, same line breaks, white text in the same place. Render a short check in `word` mode as well.
- [ ] **Step 4:** One fresh reviewer reads the whole branch; fix what it finds, each fix with a failing test first.
- [ ] **Step 5:** Show the user the frames and ask, together: merge to `main`? version 0.3.0? After the yes: the version commit (`pyproject.toml`, `uv lock`, the version in `FEATURE.md`) last on the branch, then the merge. Pushing and publishing are asked separately.
