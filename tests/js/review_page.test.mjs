// DOM tests of the review page (pipeline/review_page): the page's modules run as they are on the fake browser of
// fake_browser.mjs, against a fake review server. Each test opens the page anew (review.js starts: the first load,
// then the poll loop) and drives it as the user and Claude would: presses, typing, and polls after Claude changed the
// edit or the state. They cover what the tests of the pure functions (logic.test.mjs) cannot: the confirm dialog
// approves the version it showed, and text typed in the caption editor is never lost without a word.
// Run from the repo root: node --test tests/js/*.test.mjs. The sentences are made up.

import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FakeEvent, installBrowser, settle } from "./fake_browser.mjs";

const PAGE_DIR = new URL("../../pipeline/review_page/", import.meta.url);
const INDEX_HTML = readFileSync(new URL("index.html", PAGE_DIR), "utf8");
const POLL_MS = 3000; // review.js asks GET api/state this often

// The page's texts, word for word.
const UPDATED_TEXT = "Claude 改了剪接設定，頁面已更新。";
const CONFLICT_TEXT = "決定剛被更新過，請再看一次。";
const REFUSED_TEXT = "這個改動會讓剪接設定出錯，沒有存。請回對話請 Claude 看看。";
const UNSAVED_CAPTION_TEXT = "改的字幕還沒存，先按「儲存」或「取消」，再按同意。";
const UNSAVED_OPEN_TEXT = "改的字幕還沒存，先按「儲存」或「取消」，再改別句。";
const CAPTION_DROPPED_TEXT = "剪接設定剛被更新，你改到一半的字幕沒有存。";
const SOUND_FAILED_TEXT = "新的聲音做不出來，現在聽到的還是上一個設定。請回對話請 Claude 看看。";
const ORIGINAL_FAILED_TEXT = "處理過的聲音做不出來，現在聽到的是原音。請回對話請 Claude 看看。";

// ---- the data and the server ------------------------------------------------------------------------------------

const STYLE = {
  size_px: 56, color: "#FFFFFF", highlight: "#FFD400", outline_color: "#000000", outline_px: 4, bold: true,
  top_px: 1158, canvas_w: 1080, canvas_h: 1920, highlight_scale: 1.5, highlight_rise_px: 32.48, highlight_gap_px: 12,
};

// A kept sentence as GET api/data gives it: `text`, said from `start` at 0.2 s a character (the full stop has no time).
function sentence(id, time, start, text, more = {}) {
  const chars = Array.from(text);
  const tokens = chars.map((char, i) => (char === "。" ? { k: "char", text: char }
    : { k: "unit", text: char, start: start + i * 0.2, end: start + (i + 1) * 0.2, trim: null }));
  return {
    id, state: "kept", time, start, end: start + (chars.length - 1) * 0.2, asr: false, recognised: false,
    caption_edited: false, text, caption: text, original: text, script: text, note: null, removal: null, tokens,
    highlights: [],
    ...more,
  };
}

function pageData() {
  return {
    project: "2026-11-14-demo", version: "v1", mode: "line",
    source_s: 10, source_clock: "0:10.0", duration_s: 10, duration_clock: "0:10.0",
    segments: [[0, 10]], shots: [[0, 10, 1, 0.5, 0.5]], scenes: [], captions: [], caption_style: STYLE,
    sentences: [
      sentence("s01", "0:00.0", 0, "今天來聊三個小技巧。"),
      sentence("s02", "0:02.5", 2.5, "第一是把亮度調低。"),
      // its captions show what was recognised, which is not what the script says: it has the typo card
      sentence("s03", "0:05.0", 5, "第二是把對筆調高。", { asr: true, recognised: true, script: "第二是把對比調高。" }),
      sentence("s04", "0:07.5", 7.5, "最後記得存檔。"),
    ],
    trims: [], cuts: 0, nav: { decisions: [], listen: [], asr: ["s03"] },
    voice: {
      items: [
        voiceItem("denoise", "去雜音", "專業麥克風可以關掉", { off: "關", light: "輕", mid: "中" }),
        voiceItem("even", "拉近大小聲", "小聲的字變清楚，停頓的雜音也會大一點", { off: "關", mid: "中" }),
      ],
      value: { denoise: "mid", even: "mid" }, is_default: true, text: "預設",
    },
  };
}

function voiceItem(key, label, hint, options) {
  return { key, label, hint, options: Object.entries(options).map(([value, name]) => ({ value, label: name })) };
}

// The treated sound of an edit as the server names it: ready to play, still being made, or failed.
const soundOf = (letter, state = "ready") => (
  { id: letter.repeat(16), ready: state === "ready", failed: state === "failed" });
const urlOf = (letter) => `media/voice/${letter.repeat(16)}.mp4`;
const ORIGINAL_URL = "media/review.mp4";

// The state of the server as GET api/state gives it, without the version.
function statusOf(state, step = null) {
  const outputs = state === "done" ? { final: "out/final.mp4", preview: "out/preview.mp4" } : null;
  return { state, step, error: null, outputs };
}

// The review server as the page sees it: GET api/data and api/state from `data` and `status`, the lines of a caption
// text (one line: the text), a change of the page applied to `data` (a test can put another answer in `change`), and
// an approval that starts the job. Every request is noted in `requests`, and every answer is a copy, as JSON is.
class FakeServer {
  data = pageData();
  status = statusOf("editing");
  sound = soundOf("a");
  requests = [];
  change = (body) => this.applyChange(body.change);
  lines = (body) => ({ lines: [[{ text: body.text, big: false }]], dropped: [] });

  fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    this.requests.push({ route: `${method} ${url}`, body });
    const [status, answer] = this.answer(`${method} ${url}`, body);
    return { status, json: async () => structuredClone(answer) };
  };

  answer(route, body) {
    if (route === "GET api/data") return [200, { ...this.data, ...this.status, sound: this.sound }];
    if (route === "GET api/state") return [200, { version: this.data.version, ...this.status, sound: this.sound }];
    if (route === "POST api/caption-lines") return [200, this.lines(body)];
    if (route === "POST api/change") return this.change(body);
    if (route === "POST api/approve") {
      this.status = statusOf("working", "storyboard");
      return [202, { version: this.data.version, ...this.status }];
    }
    throw new Error(`the fake server has no route ${route}`);
  }

  // The bodies of the requests sent to `route`, in order.
  sent(route) {
    return this.requests.filter((request) => request.route === route).map((request) => request.body);
  }

  sentence(id) {
    return this.data.sentences.find((item) => item.id === id);
  }

  // The voice settings change, and the sound they ask for is still to be made: the next letter's.
  setVoice(value) {
    const voice = this.data.voice;
    Object.assign(voice.value, value);
    voice.is_default = voice.value.denoise === "mid" && voice.value.even === "mid";
    voice.text = voice.is_default ? "預設" : "改過的設定";
    this.sound = soundOf(String.fromCharCode(this.sound.id.charCodeAt(0) + 1), "pending");
  }

  newVersion() {
    this.data.version = `v${Number(this.data.version.slice(1)) + 1}`;
    return this.data.version;
  }

  // Claude changes the edit from the chat: `change` edits the data, and the version moves on.
  claude(change) {
    change(this);
    this.newVersion();
  }

  // A change the page sends, applied as the server would: a sentence's caption text, its one highlight, or its
  // removal, or the voice settings.
  applyChange(change) {
    const item = this.sentence(change.sentence);
    if (change.type === "caption") {
      Object.assign(item, { caption: change.text ?? item.original, caption_edited: change.text !== null });
    } else if (change.type === "remove") {
      Object.assign(item, { state: "removed", removal: { by_page: true, reason: "在審閱頁拿掉" } });
    } else if (change.type === "highlight") {
      item.highlights = change.on ? [[change.from, change.to]] : [];
    } else if (change.type === "voice") {
      this.setVoice(change.reset ? { denoise: "mid", even: "mid" } : { [change.item]: change.value });
    } else {
      throw new Error(`the fake server does not apply ${change.type}`);
    }
    return [200, { version: this.newVersion() }];
  }
}

// What Claude does from the chat, for server.claude.
const removes = (id) => (server) => Object.assign(server.sentence(id), {
  state: "removed", removal: { by_page: false, reason: "和主題無關" },
});
const transcribesAgain = (id) => (server) => Object.assign(server.sentence(id), {
  text: "第一是把亮度調低一點。", original: "第一是把亮度調低一點。", caption: "第一是把亮度調低一點。",
});
const changesCaption = (id, text) => (server) => Object.assign(server.sentence(id), {
  caption: text, caption_edited: true,
});

// ---- the page ---------------------------------------------------------------------------------------------------

let browser = null;
let runs = 0;

// Open the page on a new fake browser with `server` behind its fetch. review.js is imported anew (the query makes it
// another module), so it takes this browser's elements and starts: the first load, then the first poll. The modules it
// imports are the same for the whole file (it imports them by their plain URLs), so the page state of shared.js is set
// back to the one a new copy of shared.js declares.
async function openPage(server = new FakeServer()) {
  browser = installBrowser({ html: INDEX_HTML, fetch: server.fetch });
  runs += 1;
  const { page } = await import(new URL("shared.js", PAGE_DIR).href);
  Object.assign(page, (await import(new URL(`shared.js?run=${runs}`, PAGE_DIR).href)).page);
  await import(new URL(`review.js?run=${runs}`, PAGE_DIR).href);
  await settle();
  assert.equal(page.state, "editing");
  return { server, page };
}

afterEach(() => {
  browser?.restore();
  browser = null;
});

const $ = (id) => browser.document.getElementById(id);
const focused = () => browser.document.activeElement;
const notice = () => $("notice");
const row = (id) => $("sentences").querySelector(`.sentence[data-sentence="${id}"]`);
const editors = () => $("sentences").querySelectorAll(".edit");

function editorNode() {
  const found = editors();
  assert.equal(found.length, 1, "one caption editor is open");
  return found[0];
}

const field = () => editorNode().querySelector(".field-input");

// The one button under `root` whose text is `text`.
function buttonIn(root, text) {
  const found = root.querySelectorAll("button").filter((node) => node.textContent === text);
  assert.equal(found.length, 1, `one button ${text}`);
  return found[0];
}

// A press of `node` with the mouse: the focus goes to it, then it is clicked.
async function press(node) {
  node.focus();
  node.click();
  await settle();
}

// Typing `text` over the text of `input`: the field holds it, with the caret at its end.
function type(input, text) {
  input.focus();
  input.value = text;
  input.dispatchEvent(new FakeEvent("input"));
}

// The time of one poll goes by: the page asks the state, and loads the data again if the version moved on.
async function poll() {
  await browser.clock.advance(POLL_MS);
}

async function openEditorFromMenu(id) {
  await press(row(id).querySelector(".more"));
  await press(buttonIn($("pop"), "改字幕"));
}

async function openEditorFromTypoCard(id) {
  await press(row(id).querySelector("[data-typo]"));
  await press(buttonIn($("pop"), "改字幕"));
}

// The texts the notice showed after the first `from` (a count of notice().texts).
const noticesSince = (from) => notice().texts.slice(from);

// That `actual` is the element `expected` (see FakeElement.toString for why not assert.equal).
function assertSame(actual, expected, what) {
  assert.ok(actual === expected, `${what} is ${actual}, not ${expected}`);
}

function assertShowsError(text) {
  assert.equal(notice().textContent, text);
  assert.equal(notice().hidden, false);
  assert.equal(notice().classList.contains("error"), true);
}

// ---- the confirm dialog -----------------------------------------------------------------------------------------

describe("the confirm dialog approves the version it showed", () => {
  test("同意 opens it; a poll of the same version leaves it open, and 確定 approves the version it showed", async () => {
    const { server } = await openPage();
    await press($("approve"));
    assert.equal($("confirm").open, true);
    assert.equal($("confirm-body").textContent, "新長 0:10.0，剪掉 0 段。聲音：預設。0:05.0 那一句的字幕照辨識的字出，錯字會留在成品裡。");
    await poll();
    assert.equal($("confirm").open, true);
    await press($("confirm-go"));
    assert.equal($("confirm").open, false);
    assert.deepEqual(server.sent("POST api/approve"), [{ version: "v1" }]);
  });

  test("a load of another version closes it and approves nothing; opened again, it approves the new version", async () => {
    const { server } = await openPage();
    await press($("approve"));
    server.claude(changesCaption("s02", "第一是把亮度調暗。"));
    await poll();
    assert.equal($("confirm").open, false);
    assert.equal(notice().textContent, UPDATED_TEXT);
    assert.equal(notice().hidden, false);
    await press($("confirm-go")); // the version the closed dialog showed went with it: there is nothing to approve
    assert.deepEqual(server.sent("POST api/approve"), []);
    await press($("approve"));
    await press($("confirm-go"));
    assert.deepEqual(server.sent("POST api/approve"), [{ version: "v2" }]);
  });
});

// ---- 同意 and 儲存 with the caption editor -------------------------------------------------------------------------

describe("同意 and 儲存 with the caption editor", () => {
  test("同意 while the editor holds text to save says so, keeps the editor with the focus, and opens no dialog", async () => {
    const { server } = await openPage();
    await openEditorFromMenu("s02");
    const node = editorNode();
    type(field(), "第一是把亮度調暗。");
    await press($("approve"));
    assertShowsError(UNSAVED_CAPTION_TEXT);
    assert.equal($("confirm").open, false);
    assertSame(editorNode(), node, "the open editor");
    assert.equal(field().value, "第一是把亮度調暗。");
    assertSame(focused(), field(), "the focus");
    assert.deepEqual(server.sent("POST api/approve"), []);
  });

  test("同意 with an editor that holds nothing to save closes it and opens the dialog", async () => {
    await openPage();
    await openEditorFromMenu("s02");
    await press($("approve"));
    assert.equal(editors().length, 0);
    assert.equal(row("s02").hidden, false);
    assert.equal($("confirm").open, true);
    assert.deepEqual(noticesSince(0), []);
  });

  test("儲存 sends the caption with the version shown; saved, the editor closes and the notice that it was not goes", async () => {
    const { server } = await openPage();
    await openEditorFromMenu("s02");
    type(field(), "第一是把亮度調暗。");
    await press($("approve"));
    assertShowsError(UNSAVED_CAPTION_TEXT);
    await press(buttonIn(editorNode(), "儲存"));
    assert.deepEqual(server.sent("POST api/change"), [
      { version: "v1", change: { type: "caption", sentence: "s02", text: "第一是把亮度調暗。" } },
    ]);
    assert.equal(editors().length, 0);
    assert.equal(row("s02").hidden, false);
    assert.ok(buttonIn(row("s02"), "已改字幕　復原"));
    assert.equal(notice().hidden, true);
  });

  test("a 儲存 the server refuses keeps the editor with its text, and the notice says why", async () => {
    const server = new FakeServer();
    server.change = () => [422, { error: REFUSED_TEXT }];
    await openPage(server);
    await openEditorFromMenu("s02");
    const node = editorNode();
    type(field(), "第一是把亮度調暗。");
    await press(buttonIn(node, "儲存"));
    assert.equal(server.sent("POST api/change").length, 1);
    assertSame(editorNode(), node, "the open editor");
    assert.equal(field().value, "第一是把亮度調暗。");
    assertShowsError(REFUSED_TEXT);
  });
});

// ---- an editor the page closes on its own -----------------------------------------------------------------------

describe("an editor the page closes on its own says so when it drops typed text", () => {
  for (const [what, change] of [["removes", removes("s02")], ["transcribes again", transcribesAgain("s02")]]) {
    test(`a poll after Claude ${what} its sentence drops typed text with CAPTION_DROPPED_TEXT, not UPDATED_TEXT`, async () => {
      const { server } = await openPage();
      await openEditorFromMenu("s02");
      type(field(), "第一是把亮度調暗。");
      const from = notice().texts.length;
      server.claude(change);
      await poll();
      assert.deepEqual(noticesSince(from), [CAPTION_DROPPED_TEXT]);
      assertShowsError(CAPTION_DROPPED_TEXT);
      assert.equal(editors().length, 0);
      assert.equal(row("s02").hidden, false);
    });
  }

  test("with nothing typed, the same poll closes the editor and says only that Claude changed the edit", async () => {
    const { server } = await openPage();
    await openEditorFromMenu("s02");
    server.claude(removes("s02"));
    await poll();
    assert.deepEqual(noticesSince(0), [UPDATED_TEXT]);
    assert.equal(notice().classList.contains("error"), false);
    assert.equal(editors().length, 0);
    assert.equal(row("s02").hidden, false);
  });

  for (const state of ["approved", "working", "done"]) {
    test(`a poll that finds the state ${state} drops typed text with CAPTION_DROPPED_TEXT`, async () => {
      const { server } = await openPage();
      await openEditorFromMenu("s02");
      type(field(), "第一是把亮度調暗。");
      server.status = statusOf(state, state === "working" ? "render" : null);
      await poll();
      assert.deepEqual(noticesSince(0), [CAPTION_DROPPED_TEXT]);
      assertShowsError(CAPTION_DROPPED_TEXT);
      assert.equal(editors().length, 0);
      assert.equal($("review").hidden, true);
    });

    test(`a poll that finds the state ${state} closes an editor with nothing typed without a notice`, async () => {
      const { server } = await openPage();
      await openEditorFromMenu("s02");
      server.status = statusOf(state, state === "working" ? "render" : null);
      await poll();
      assert.deepEqual(noticesSince(0), []);
      assert.equal(notice().hidden, true);
      assert.equal(editors().length, 0);
    });
  }

  test("a change whose reload finds the editor's sentence removed by Claude says CAPTION_DROPPED_TEXT, not UPDATED_TEXT", async () => {
    const server = new FakeServer();
    server.change = (body) => {
      const answer = server.applyChange(body.change);
      server.claude(removes("s02")); // after the change, before the page loads the data again
      return answer;
    };
    await openPage(server);
    await openEditorFromMenu("s02");
    type(field(), "第一是把亮度調暗。");
    await press(row("s04").querySelector(".more"));
    await press(buttonIn($("pop"), "拿掉這一句"));
    assert.deepEqual(server.sent("POST api/change"), [{ version: "v1", change: { type: "remove", sentence: "s04" } }]);
    assert.deepEqual(noticesSince(0), [CAPTION_DROPPED_TEXT]);
    assertShowsError(CAPTION_DROPPED_TEXT);
    assert.equal(editors().length, 0);
  });

  test("a change refused as a conflict whose reload drops typed text says CAPTION_DROPPED_TEXT, not the conflict", async () => {
    const server = new FakeServer();
    server.change = () => {
      server.claude(removes("s02"));
      return [409, { error: CONFLICT_TEXT, conflict: true }];
    };
    await openPage(server);
    await openEditorFromMenu("s02");
    type(field(), "第一是把亮度調暗。");
    await press(row("s04").querySelector(".more"));
    await press(buttonIn($("pop"), "拿掉這一句"));
    assert.equal(server.sent("POST api/change").length, 1);
    assert.deepEqual(noticesSince(0), [CAPTION_DROPPED_TEXT]);
    assertShowsError(CAPTION_DROPPED_TEXT);
    assert.equal(editors().length, 0);
  });

  test("the user's own 儲存 and 取消 never say CAPTION_DROPPED_TEXT", async () => {
    const { server } = await openPage();
    await openEditorFromMenu("s02");
    type(field(), "第一是把亮度調暗。");
    await press(buttonIn(editorNode(), "儲存"));
    assert.equal(server.sent("POST api/change").length, 1);
    assert.equal(editors().length, 0);
    await openEditorFromMenu("s04");
    type(field(), "最後記得要存檔。");
    await press(buttonIn(editorNode(), "取消"));
    assert.equal(editors().length, 0);
    assert.equal(server.sent("POST api/change").length, 1);
    assert.equal(notice().texts.includes(CAPTION_DROPPED_TEXT), false);
  });
});

// ---- the editor of another sentence -----------------------------------------------------------------------------

describe("an open caption editor stays when asking for an editor would drop its typed text", () => {
  const ways = [["the ⋯ menu", openEditorFromMenu, "s02"], ["the typo card", openEditorFromTypoCard, "s03"]];
  for (const [how, openOther, other] of ways) {
    test(`asked from ${how}, the other editor does not open, and the open one keeps its text and the focus`, async () => {
      const { server } = await openPage();
      await openEditorFromMenu("s01");
      const node = editorNode();
      const input = field();
      type(input, "今天來聊三個好技巧。");
      const sent = server.requests.length;
      await openOther(other);
      assert.deepEqual(noticesSince(0), [UNSAVED_OPEN_TEXT]);
      assertShowsError(UNSAVED_OPEN_TEXT);
      assertSame(editorNode(), node, "the open editor");
      assert.equal(input.value, "今天來聊三個好技巧。");
      assertSame(focused(), input, "the focus");
      assert.equal(row(other).hidden, false);
      assert.equal($("pop").hidden, true);
      assert.equal(server.requests.length, sent);
    });
  }

  test("an open editor with nothing to save closes, and the other one opens, without a notice", async () => {
    await openPage();
    await openEditorFromMenu("s01");
    await openEditorFromMenu("s02");
    assert.equal(field().value, "第一是把亮度調低。");
    assert.equal(row("s01").hidden, false);
    assert.equal(row("s02").hidden, true);
    assert.deepEqual(noticesSince(0), []);
  });

  test("the editor of the same sentence asked for again stays as it is, with its typed text, selection and focus, and no notice", async () => {
    const { server } = await openPage();
    await openEditorFromTypoCard("s03");
    const old = editorNode();
    const input = field();
    type(input, "第二是把對比調高。");
    input.setSelectionRange(3, 5);
    const asked = server.sent("POST api/caption-lines").length;
    await press($("asr")); // the navigation goes to the sentence of the typo, and opens its card
    await press(buttonIn($("pop"), "改字幕"));
    assertSame(editorNode(), old, "the open editor"); // no new editor opened, and the old one was not closed
    assert.equal(old.isConnected, true);
    assert.equal(row("s03").hidden, true);
    assertSame(field(), input, "the field");
    assert.equal(input.value, "第二是把對比調高。");
    assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 5]);
    assertSame(focused(), input, "the focus");
    assert.equal($("pop").hidden, true);
    assert.deepEqual(noticesSince(0), []);
    assert.equal(server.sent("POST api/caption-lines").length, asked); // no new editor asked for lines
    await press(buttonIn(editorNode(), "儲存")); // the kept text is what 儲存 sends
    assert.deepEqual(server.sent("POST api/change"), [
      { version: "v1", change: { type: "caption", sentence: "s03", text: "第二是把對比調高。" } },
    ]);
  });

  test("the editor of the same sentence asked for again with nothing typed stays too, and takes the focus back", async () => {
    await openPage();
    await openEditorFromTypoCard("s03");
    const old = editorNode();
    $("slow").focus();
    await openEditorFromTypoCard("s03");
    assertSame(editorNode(), old, "the open editor");
    assert.equal(field().value, "第二是把對筆調高。");
    assertSame(focused(), field(), "the focus");
    assert.deepEqual(noticesSince(0), []);
  });

  test("after the notice, 儲存 of the open editor saves it and takes the notice away", async () => {
    const { server } = await openPage();
    await openEditorFromMenu("s01");
    type(field(), "今天來聊三個好技巧。");
    await openEditorFromMenu("s02");
    assertShowsError(UNSAVED_OPEN_TEXT);
    await press(buttonIn(editorNode(), "儲存"));
    assert.deepEqual(server.sent("POST api/change"), [
      { version: "v1", change: { type: "caption", sentence: "s01", text: "今天來聊三個好技巧。" } },
    ]);
    assert.equal(editors().length, 0);
    assert.equal(notice().hidden, true);
  });
});

// ---- the caption Claude changed under an open editor ------------------------------------------------------------

describe("an open editor whose sentence's caption Claude changed", () => {
  const NEW = "今天來聊三個小撇步。";

  // The editor of s01 is open with nothing typed in its field, which has the focus and the caret at `caret`; Claude
  // changes the caption of s01, and a poll loads it.
  async function followed({ caret = [2, 2], focusElsewhere = false } = {}) {
    const opened = await openPage();
    await openEditorFromMenu("s01");
    field().setSelectionRange(...caret);
    assertSame(focused(), field(), "the focus");
    if (focusElsewhere) $("slow").focus();
    opened.server.claude(changesCaption("s01", NEW));
    await poll();
    return opened;
  }

  test("a field nothing was typed in takes the new caption with its marks and the caret at its end, and asks its lines", async () => {
    const { server } = await followed();
    const input = field();
    assert.equal(input.value, NEW);
    const marks = editorNode().querySelector(".field-marks");
    assert.equal(marks.textContent, NEW);
    assert.deepEqual(marks.querySelectorAll("mark").map((mark) => mark.textContent), ["撇步"]);
    assert.deepEqual([input.selectionStart, input.selectionEnd], [NEW.length, NEW.length]);
    assertSame(focused(), input, "the focus");
    assert.deepEqual(server.sent("POST api/caption-lines").at(-1), { sentence: "s01", text: NEW });
    assert.deepEqual(noticesSince(0), [UPDATED_TEXT]);
  });

  test("a field without the focus takes the new caption but not the focus", async () => {
    await followed({ focusElsewhere: true });
    assert.equal(field().value, NEW);
    assertSame(focused(), $("slow"), "the focus");
  });

  test("then 儲存 sends nothing, and the editor closes", async () => {
    const { server } = await followed();
    await press(buttonIn(editorNode(), "儲存"));
    assert.deepEqual(server.sent("POST api/change"), []);
    assert.equal(editors().length, 0);
  });

  test("then a poll that finds the state approved closes the editor without CAPTION_DROPPED_TEXT", async () => {
    const { server } = await followed();
    server.status = statusOf("approved");
    await poll();
    assert.equal(editors().length, 0);
    assert.equal(notice().texts.includes(CAPTION_DROPPED_TEXT), false);
  });

  test("then the editor of another sentence opens", async () => {
    await followed();
    await openEditorFromMenu("s02");
    assert.equal(field().value, "第一是把亮度調低。");
    assert.equal(row("s01").hidden, false);
    assert.equal(notice().texts.includes(UNSAVED_OPEN_TEXT), false);
  });

  test("a field the user typed in keeps its text, the focus and the selection, and still holds text to save", async () => {
    const { server, page } = await openPage();
    await openEditorFromMenu("s01");
    const input = field();
    type(input, "今天來聊三個好技巧。");
    input.setSelectionRange(3, 5);
    server.claude(changesCaption("s01", NEW));
    await poll();
    assertSame(field(), input, "the field");
    assert.equal(input.value, "今天來聊三個好技巧。");
    assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 5]);
    assertSame(focused(), input, "the focus");
    assert.equal(page.editor.saved, NEW); // what the field is compared with now: the caption Claude saved
    await press($("approve"));
    assertShowsError(UNSAVED_CAPTION_TEXT);
    assert.equal($("confirm").open, false);
    await press(buttonIn(editorNode(), "儲存"));
    assert.deepEqual(server.sent("POST api/change"), [
      { version: "v2", change: { type: "caption", sentence: "s01", text: "今天來聊三個好技巧。" } },
    ]);
  });
});

// ---- the running clock ------------------------------------------------------------------------------------------

describe("the player's clock never reads past the length it is shown with", () => {
  test("at the end of a reel whose unrounded length sits at an x.x5 edge, the running part is the length string too", async () => {
    const server = new FakeServer();
    // 12.3496 s unrounded: the server writes 0:12.3, but its length rounded to the millisecond (12.35) is 0:12.4 to clock
    Object.assign(server.data, { source_s: 13, source_clock: "0:13.0", duration_s: 12.35, duration_clock: "0:12.3", segments: [[0, 12.35]] });
    await openPage(server);
    const video = $("video");
    video.currentTime = 12.34;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal($("clock").textContent, "0:12.3 / 0:12.3");
    video.currentTime = 12.35;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal($("clock").textContent, "0:12.3 / 0:12.3");
    video.currentTime = 5;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal($("clock").textContent, "0:05.0 / 0:12.3");
  });
});

// ---- the punch-in ---------------------------------------------------------------------------------------------

describe("the player shows the punch-in of the shot that plays", () => {
  test("a punched-in shot scales the video about its anchor; a shot at the base framing leaves it as it is", async () => {
    const server = new FakeServer();
    Object.assign(server.data, {
      segments: [[0, 4], [5, 10]], shots: [[0, 4, 1, 0.5, 0.5], [5, 10, 1.1, 0.2, 0.43]],
      duration_s: 9, duration_clock: "0:09.0",
    });
    await openPage(server);
    const video = $("video");
    video.currentTime = 6;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(video.style.transform, "scale(1.1)");
    assert.equal(video.style.transformOrigin, "20% 43%");
    video.currentTime = 1;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(video.style.transform, "");
    assert.equal(video.style.transformOrigin, "");
  });

  test("past the end of the reel the video keeps the framing of the last shot", async () => {
    const server = new FakeServer();
    Object.assign(server.data, {
      segments: [[0, 4], [5, 10]], shots: [[0, 4, 1, 0.5, 0.5], [5, 10, 1.1, 0.2, 0.43]],
      duration_s: 9, duration_clock: "0:09.0",
    });
    await openPage(server);
    const video = $("video");
    video.currentTime = 1;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(video.style.transform, "");
    video.currentTime = 11;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(video.style.transform, "scale(1.1)");
    assert.equal(video.style.transformOrigin, "20% 43%");
  });

  test("a reload that changes the shots frames the paused video anew", async () => {
    const server = new FakeServer();
    Object.assign(server.data, {
      segments: [[0, 4], [5, 10]], shots: [[0, 4, 1, 0.5, 0.5], [5, 10, 1.1, 0.2, 0.43]],
      duration_s: 9, duration_clock: "0:09.0",
    });
    await openPage(server);
    const video = $("video");
    video.currentTime = 6;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(video.style.transform, "scale(1.1)");
    server.claude((s) => { s.data.shots = [[0, 4, 1.1, 0.5, 0.5], [5, 10, 1, 0.2, 0.43]]; });
    await poll();
    assert.equal(notice().textContent, UPDATED_TEXT);
    assert.equal(video.style.transform, "");
    assert.equal(video.style.transformOrigin, "");
  });
});

// ---- the animation cards --------------------------------------------------------------------------------------

describe("the player shows the label of the animation that plays", () => {
  const LABEL = "動畫：數字卡　兩小時／一天多撐";

  test("the label is over the video while its scene plays, and gone before and after", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL }];
    await openPage(server);
    const video = $("video");
    const label = $("scene");
    video.currentTime = 1;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(label.hidden, true);
    video.currentTime = 3;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(label.hidden, false);
    assert.equal(label.textContent, LABEL);
    video.currentTime = 4.5;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(label.hidden, true);
    assert.equal(label.textContent, "");
  });

  test("a reload that takes the scene away hides its label on the paused video", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL }];
    await openPage(server);
    const video = $("video");
    video.currentTime = 3;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal($("scene").hidden, false);
    server.claude((s) => { s.data.scenes = []; });
    await poll();
    assert.equal(notice().textContent, UPDATED_TEXT);
    assert.equal($("scene").hidden, true);
  });
});

describe("the player lays the still of a card over the video while its scene plays", () => {
  const LABEL = "動畫：數字卡　兩小時／一天多撐";
  const STILL = `scene-stills/${"ab".repeat(32)}.png`;
  const OTHER = `scene-stills/${"cd".repeat(32)}.png`;

  function at(t) {
    const video = $("video");
    video.currentTime = t;
    video.dispatchEvent(new FakeEvent("timeupdate"));
  }

  function loaded(image) {
    image.dispatchEvent(new FakeEvent("load"));
  }

  test("a scene with a still shows the still instead of its label, and neither shows before or after", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL, still: STILL }];
    await openPage(server);
    const still = $("scene-still");
    at(1);
    assert.equal(still.hidden, true);
    at(3);
    assert.equal(still.src, STILL);
    assert.equal(still.hidden, true); // until it has loaded: the image would still show what it held before
    loaded(still);
    assert.equal(still.hidden, false);
    assert.equal(still.alt, LABEL);
    assert.equal($("scene").hidden, true);
    at(4.5);
    assert.equal(still.hidden, true);
    assert.equal($("scene").hidden, true);
  });

  test("a scene without a still shows its label and no still", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL, still: null }];
    await openPage(server);
    at(3);
    assert.equal($("scene-still").hidden, true);
    assert.equal($("scene").hidden, false);
    assert.equal($("scene").textContent, LABEL);
  });

  test("a reload that gives the scene another still shows the new one on the paused video", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL, still: STILL }];
    await openPage(server);
    at(3);
    loaded($("scene-still"));
    server.claude((s) => { s.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL, still: OTHER }]; });
    await poll();
    assert.equal(notice().textContent, UPDATED_TEXT);
    assert.equal($("scene-still").src, OTHER);
    assert.equal($("scene-still").hidden, true);
    loaded($("scene-still"));
    assert.equal($("scene-still").hidden, false);
  });

  test("the next scene does not show the still of the one before while its own loads", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL, still: STILL },
                          { start: 4.5, end: 6.5, label: LABEL, still: OTHER }];
    await openPage(server);
    at(3);
    loaded($("scene-still"));
    at(5);
    assert.equal($("scene-still").src, OTHER);
    assert.equal($("scene-still").hidden, true);
    loaded($("scene-still"));
    assert.equal($("scene-still").hidden, false);
  });

  test("a still that does not load shows the label instead, also the next time the scene plays", async () => {
    const server = new FakeServer();
    server.data.scenes = [{ start: 2.5, end: 4.5, label: LABEL, still: STILL }];
    await openPage(server);
    at(3);
    $("scene-still").dispatchEvent(new FakeEvent("error"));
    assert.equal($("scene-still").hidden, true);
    assert.equal($("scene").hidden, false);
    assert.equal($("scene").textContent, LABEL);
    at(1);
    at(3);
    assert.equal($("scene-still").hidden, true);
    assert.equal($("scene").textContent, LABEL);
  });
});

// ---- highlights -------------------------------------------------------------------------------------------------

// Put the video at source time `t`, paused.
function videoAt(t) {
  const video = $("video");
  video.currentTime = t;
  video.dispatchEvent(new FakeEvent("timeupdate"));
}

// The words of the caption of sentence `id` in the transcript, and the one that holds character `index` (code points).
const words = (id) => row(id).querySelectorAll("[data-from]");
function word(id, index) {
  const found = words(id).filter((node) => {
    const from = Number(node.dataset.from);
    return from <= index && index < from + Array.from(node.textContent).length;
  });
  assert.equal(found.length, 1, `one word holds character ${index} of ${id}`);
  return found[0];
}

function pressDown(node) {
  node.dispatchEvent(new FakeEvent("pointerdown", { button: 0 }));
  node.dispatchEvent(new FakeEvent("mousedown", { button: 0 }));
}

// A drag from the start of `first` to the end of `last` (or back): the press, the selection it makes, the release, and
// the click a browser sends after it.
async function drag(first, last, backwards = false) {
  const ends = [[first, 0], [last, last.textContent.length]];
  if (backwards) ends.reverse();
  const [[from, start], [to, end]] = ends;
  pressDown(from);
  browser.selection.select(from, start, to, end);
  to.dispatchEvent(new FakeEvent("mouseup", { button: 0 }));
  to.click();
  await settle();
}

// A press and release of `node` without a drag.
async function tap(node) {
  pressDown(node);
  node.dispatchEvent(new FakeEvent("mouseup", { button: 0 }));
  node.click();
  await settle();
}

const popButtons = () => $("pop").querySelectorAll("button").map((node) => node.textContent);
const highlightsSent = (server) => server.sent("POST api/change").map((body) => body.change);
const HL = (sentence, from, to, on) => ({ type: "highlight", sentence, from, to, on });

describe("a selection in the transcript is highlighted", () => {
  for (const backwards of [false, true]) {
    test(`劃重點 sends the selected characters, dragged ${backwards ? "backwards" : "forwards"}`, async () => {
      const { server } = await openPage();
      await drag(word("s02", 3), word("s02", 4), backwards);
      assert.equal($("pop").hidden, false);
      assert.deepEqual(popButtons(), ["劃重點"]);
      await press(buttonIn($("pop"), "劃重點"));
      assert.deepEqual(server.sent("POST api/change"), [{ version: "v1", change: HL("s02", 3, 5, true) }]);
      assert.equal($("pop").hidden, true);
      assert.deepEqual(words("s02").filter((node) => node.classList.contains("hl")).map((node) => node.textContent),
        ["把", "亮"]);
    });
  }

  test("marks and labels inside the selection are not caption text and move nothing", async () => {
    const server = new FakeServer();
    const s02 = server.sentence("s02");
    const trim = (id, more) => ({ id, start: 3, end: 3.2, time: "0:03.0", label: "", text: "", cut: true, suggest_cut: true,
      decision: false, listen: false, listen_note: null, note: "", number: null, ...more });
    server.data.trims = [trim("t01", { number: 1, decision: true }), trim("t02"), trim("t03")];
    server.data.nav.decisions = ["t01"];
    s02.tokens[4].trim = "t01"; // 亮 is in a decision's mark, which starts with its number
    s02.tokens.splice(5, 0, { k: "pause", trim: "t02", text: "停頓 0.8 秒" }, { k: "trim", trim: "t03", text: "那個" });
    await openPage(server);
    assert.equal(row("s02").querySelector(".num").textContent, "1");
    await drag(word("s02", 3), word("s02", 7));
    await press(buttonIn($("pop"), "劃重點"));
    assert.deepEqual(highlightsSent(server), [HL("s02", 3, 8, true)]);
  });

  test("a character outside the BMP before the selection counts as one", async () => {
    const server = new FakeServer();
    server.data.sentences[1] = sentence("s02", "0:02.5", 2.5, "𠮷野家的亮度。");
    await openPage(server);
    await drag(word("s02", 4), word("s02", 5));
    await press(buttonIn($("pop"), "劃重點"));
    assert.deepEqual(highlightsSent(server), [HL("s02", 4, 6, true)]);
  });

  test("a part of a word takes the whole word, and the full stop at the end stays out", async () => {
    const server = new FakeServer();
    const s02 = sentence("s02", "0:02.5", 2.5, "打開 app。");
    s02.tokens = [...s02.tokens.slice(0, 2), { k: "char", text: " " },
      { k: "unit", text: "app", start: 3.1, end: 3.5, trim: null }, { k: "char", text: "。" }];
    server.data.sentences[1] = s02;
    await openPage(server);
    const app = word("s02", 4);
    pressDown(app);
    browser.selection.select(app, 1, word("s02", 6), 1);
    word("s02", 6).dispatchEvent(new FakeEvent("mouseup", { button: 0 }));
    await press(buttonIn($("pop"), "劃重點"));
    assert.deepEqual(highlightsSent(server), [HL("s02", 3, 6, true)]);
  });

  test("a selection that is all highlighted offers 取消重點, one that is so in part 劃重點", async () => {
    const server = new FakeServer();
    server.sentence("s02").highlights = [[3, 6]];
    await openPage(server);
    await drag(word("s02", 2), word("s02", 4));
    assert.deepEqual(popButtons(), ["劃重點"]);
    await drag(word("s02", 4), word("s02", 5));
    assert.deepEqual(popButtons(), ["取消重點"]);
    await press(buttonIn($("pop"), "取消重點"));
    assert.deepEqual(highlightsSent(server), [HL("s02", 4, 6, false)]);
  });

  test("a selection over two sentences shows the hint and no button", async () => {
    await openPage();
    await drag(word("s01", 6), word("s02", 2));
    assert.equal($("pop").hidden, false);
    assert.equal($("pop").textContent, "一次劃一句，請只選同一句裡的字");
    assert.deepEqual(popButtons(), []);
  });

  test("a selection that takes only the full stop of the sentence before is one of the next sentence", async () => {
    await openPage();
    await drag(word("s01", 9), word("s02", 2));
    assert.deepEqual(popButtons(), ["劃重點"]);
  });

  test("a selection of only marks, one outside the transcript and one in the popover show nothing", async () => {
    const { server } = await openPage();
    await drag(word("s02", 8), word("s02", 8)); // 。
    assert.equal($("pop").hidden, true);
    await drag($("lengths"), $("cuts"));
    assert.equal($("pop").hidden, true);
    await drag(word("s02", 3), word("s02", 4));
    const button = buttonIn($("pop"), "劃重點");
    pressDown(button); // the selection is still there
    button.dispatchEvent(new FakeEvent("mouseup", { button: 0 }));
    assertSame(buttonIn($("pop"), "劃重點"), button, "the button under the press");
    button.click();
    await settle();
    assert.equal(highlightsSent(server).length, 1);
  });

  test("the click that ends a drag neither plays nor opens another card; the next click does", async () => {
    const { server } = await openPage();
    await drag(word("s03", 0), word("s03", 1)); // its words open the typo card
    assert.deepEqual(popButtons(), ["劃重點"]);
    await drag(word("s02", 0), word("s02", 1));
    assert.equal($("video").paused, true);
    await tap(word("s02", 5)); // the press takes the selection away
    assert.equal($("pop").hidden, true);
    assert.equal($("video").paused, false);
    assert.ok(Math.abs($("video").currentTime - 3.5) < 0.01);
    assert.deepEqual(highlightsSent(server), []);
  });

  test("the buttons are off while a change is on its way, and new data closes the card", async () => {
    const { server, page } = await openPage();
    await drag(word("s02", 3), word("s02", 4));
    server.claude(changesCaption("s01", "今天來聊兩個小技巧。"));
    await poll();
    assert.equal($("pop").hidden, true);
    page.busy = true;
    await drag(word("s02", 3), word("s02", 4));
    assert.equal(buttonIn($("pop"), "劃重點").disabled, true);
  });
});

describe("a press that is not quite still, and what a drag leaves behind", () => {
  const PLACE = { button: 0, clientX: 100, clientY: 50, detail: 1 };

  // A press of `node` whose release is `moved` pixels to the right, which selected its character on the way.
  async function shakyPress(node, moved, more = {}) {
    const release = { ...PLACE, clientX: PLACE.clientX + moved, ...more };
    node.dispatchEvent(new FakeEvent("pointerdown", PLACE));
    node.dispatchEvent(new FakeEvent("mousedown", { ...PLACE, ...more }));
    browser.selection.select(node, 0, node, node.textContent.length);
    node.dispatchEvent(new FakeEvent("mouseup", release));
    node.click();
    await settle();
  }

  // A server whose sentence s02 has extra speech in a decision's mark, which is not text of the caption.
  function withExtraSpeech() {
    const server = new FakeServer();
    server.data.trims = [{ id: "t01", start: 3, end: 3.2, time: "0:03.0", label: "腳本外的話", text: "順便說一下", cut: false,
      suggest_cut: true, decision: true, listen: false, listen_note: null, note: "", number: 1 }];
    server.data.nav.decisions = ["t01"];
    server.sentence("s02").tokens.splice(3, 0, { k: "trim", trim: "t01", text: "順便說一下" });
    return server;
  }
  const extra = () => row("s02").querySelector("[data-trim]");

  test("a click that moves 3 pixels is a click: a word plays, and nothing stays selected", async () => {
    await openPage();
    await shakyPress(word("s02", 5), 3);
    assert.equal($("pop").hidden, true);
    assert.equal($("video").paused, false);
    assert.ok(Math.abs($("video").currentTime - 3.5) < 0.01);
    assert.equal(browser.selection.isCollapsed, true);
  });

  test("a click that moves 3 pixels on a decision's mark opens its card", async () => {
    await openPage(withExtraSpeech());
    await shakyPress(extra(), 3);
    assert.ok(popButtons().some((text) => text.startsWith("保留")));
  });

  test("a drag over one character, and a double click that does not move, still select", async () => {
    await openPage();
    await shakyPress(word("s02", 5), 9);
    assert.deepEqual(popButtons(), ["劃重點"]);
    await shakyPress(word("s02", 3), 0, { detail: 2 });
    assert.deepEqual(popButtons(), ["劃重點"]);
  });

  test("a drag over nothing to highlight closes the card of the selection before", async () => {
    const { server } = await openPage(withExtraSpeech());
    await drag(word("s02", 3), word("s02", 4));
    assert.deepEqual(popButtons(), ["劃重點"]);
    await drag(extra(), extra());
    assert.equal($("pop").hidden, true);
    await drag(word("s03", 3), word("s03", 4)); // a sentence whose words open the typo card
    await drag(word("s03", 8), word("s03", 8)); // its full stop
    assert.equal($("pop").hidden, true);
    assert.deepEqual(highlightsSent(server), []);
  });

  test("the transcript does not scroll to the sentence that plays while a drag is on, and does after it", async () => {
    await openPage();
    $("video").play();
    videoAt(1);
    row("s02").getBoundingClientRect = () => ({ top: 500, bottom: 530, left: 0, right: 0, width: 0, height: 30 });
    row("s03").getBoundingClientRect = () => ({ top: 700, bottom: 730, left: 0, right: 0, width: 0, height: 30 });
    pressDown(word("s01", 1));
    videoAt(3);
    assert.equal($("script").scrollTop, 0);
    word("s01", 1).dispatchEvent(new FakeEvent("mouseup", { button: 0 }));
    videoAt(5.5);
    assert.ok($("script").scrollTop > 0);
  });
});

describe("a press on a highlighted word", () => {
  test("opens its card: 取消重點 takes off the whole range, 從這裡播放 plays from the word", async () => {
    const server = new FakeServer();
    server.sentence("s02").highlights = [[3, 6]];
    await openPage(server);
    await tap(word("s02", 4));
    assert.equal($("video").paused, true);
    assert.deepEqual(popButtons(), ["取消重點", "從這裡播放"]);
    await press(buttonIn($("pop"), "從這裡播放"));
    assert.equal($("pop").hidden, true);
    assert.equal($("video").paused, false);
    assert.ok(Math.abs($("video").currentTime - 3.3) < 0.01);
    await tap(word("s02", 5));
    await press(buttonIn($("pop"), "取消重點"));
    assert.deepEqual(highlightsSent(server), [HL("s02", 3, 6, false)]);
    assert.equal(row("s02").querySelectorAll(".hl").length, 0);
  });

  test("in a sentence with recognised text it opens the highlight's card, elsewhere in it the typo card", async () => {
    const server = new FakeServer();
    server.sentence("s03").highlights = [[4, 6]];
    await openPage(server);
    await tap(word("s03", 4));
    assert.deepEqual(popButtons(), ["取消重點", "從這裡播放"]);
    await tap(word("s03", 0));
    assert.ok(popButtons().includes("改字幕"));
  });

  test("in a candidate's mark it opens the candidate's card, and the word is still yellow", async () => {
    const server = new FakeServer();
    server.data.trims = [{ id: "t01", start: 3.3, end: 3.5, time: "0:03.3", label: "重複", text: "亮", cut: false, suggest_cut: true,
      decision: false, listen: false, listen_note: null, note: "", number: null }];
    server.sentence("s02").tokens[4].trim = "t01";
    server.sentence("s02").highlights = [[3, 6]];
    await openPage(server);
    assert.equal(word("s02", 4).classList.contains("hl"), true);
    await tap(word("s02", 4));
    assert.ok(popButtons().includes("保留"));
  });
});

describe("a change that takes a highlight off says so", () => {
  for (const [dropped, shown] of [[["兩小時"], "「兩小時」的重點拿掉了"], [["兩小時", "調低"], "「兩小時」、「調低」的重點拿掉了"]]) {
    test(`已改字幕　復原 that loses ${dropped.length} says ${shown}`, async () => {
      const server = new FakeServer();
      changesCaption("s02", "第一是多撐兩小時。")(server);
      server.change = (body) => [200, { ...server.applyChange(body.change)[1], dropped }];
      await openPage(server);
      await press(buttonIn(row("s02"), "已改字幕　復原"));
      assert.equal(notice().textContent, shown);
      assert.equal(notice().hidden, false);
      assert.equal(notice().classList.contains("error"), false);
    });
  }

  test("one that loses none says nothing", async () => {
    const server = new FakeServer();
    changesCaption("s02", "第一是多撐兩小時。")(server);
    await openPage(server);
    await press(buttonIn(row("s02"), "已改字幕　復原"));
    assert.deepEqual(noticesSince(0), []);
  });
});

// The gap before each of the caption pieces `nodes`, in pixels of the reel: a margin in em of the piece's own size.
function gapsInPixels(nodes) {
  return nodes.map((node) => parseFloat(node.style.marginLeft || "0") * parseFloat(node.style.fontSize || "1") * STYLE.size_px)
    .map((px) => Math.round(px * 100) / 100);
}

describe("highlighted words in the caption over the video", () => {
  const PIECES = [{ text: "多撐", t: 0, big: false }, { text: "兩小時", t: 1, big: true, gap: true }];

  async function open(mode) {
    const server = new FakeServer();
    Object.assign(server.data, { mode, captions: [
      { start: 0, end: 2, pieces: PIECES }, { start: 2, end: 4, pieces: [{ text: "省電", t: 2, big: false }] }] });
    await openPage(server);
    $("player").clientWidth = 540; // half the canvas
    videoAt(9); // no caption: the next one is drawn at this width (a browser would tell the ResizeObserver)
    return server;
  }
  const pieces = () => $("caption").children;
  const top = () => Number.parseFloat($("caption").style.top);

  test("line mode: bigger and in the highlight colour, and the line higher only while it shows", async () => {
    await open("line");
    videoAt(0.5);
    assert.deepEqual(pieces().map((node) => node.style.color), ["#FFFFFF", "#FFD400"]);
    assert.equal(pieces()[0].style.fontSize ?? "", "");
    assert.equal(pieces()[1].style.fontSize, "1.5em");
    assert.ok(Math.abs(top() - (1158 - 32.48) / 2) < 1e-6);
    assert.equal($("caption").style.fontSize, "28px");
    assert.deepEqual(gapsInPixels(pieces()), [0, 12]);
    videoAt(2.5);
    assert.equal(top(), 579);
    videoAt(0.5);
    assert.ok(Math.abs(top() - (1158 - 32.48) / 2) < 1e-6);
  });

  test("word mode: bigger from the start, in the highlight colour once spoken", async () => {
    await open("word");
    videoAt(0.5);
    assert.deepEqual(pieces().map((node) => node.style.color), ["#FFD400", "#FFFFFF"]);
    assert.equal(pieces()[1].style.fontSize, "1.5em");
    videoAt(1.5);
    assert.deepEqual(pieces().map((node) => node.style.color), ["#FFD400", "#FFD400"]);
  });

  test("the caption editor shows its lines with the highlights, over the video too, and names the ones that go", async () => {
    const server = await open("line");
    server.lines = () => ({ dropped: ["兩小時", "調低"], lines: [[
      { text: "第一是把", big: false }, { text: "亮度", big: true, gap: true }, { text: "調", big: false, gap: true }]] });
    await openEditorFromMenu("s02");
    const line = editorNode().querySelector(".lines").children[0];
    assert.equal(line.textContent, "第一是把亮度調");
    assert.deepEqual(line.children.map((node) => node.style.fontSize ?? ""), ["", "1.5em", ""]);
    assert.deepEqual(gapsInPixels(line.children), [0, 12, 12]);
    assert.ok(editorNode().textContent.includes("存了之後，「兩小時」、「調低」的重點會拿掉"));
    videoAt(3);
    assert.deepEqual(pieces().map((node) => [node.textContent, node.style.color]), [["第一是把", "#FFFFFF"], ["亮度", "#FFD400"],
      ["調", "#FFFFFF"]]);
    server.lines = () => ({ lines: [[{ text: "第一", big: false }]], dropped: [] });
    type(field(), "第一");
    await browser.clock.advance(300);
    assert.equal(editorNode().textContent.includes("的重點會拿掉"), false);
  });
});

// ---- the voice settings -----------------------------------------------------------------------------------------

const card = () => $("sound-card");
const cardState = () => card().querySelector(".sound-state").textContent;
const optionOf = (label, name) => {
  const group = card().querySelectorAll("[role=group]").find((node) => node.getAttribute("aria-label") === label);
  return buttonIn(group, name);
};
const pressed = (node) => node.getAttribute("aria-pressed") === "true";
const isOff = (node) => node.getAttribute("aria-disabled") === "true"; // it keeps the focus, which disabled would not
const openCard = () => press($("sound"));
// The server has made the sound the edit asks for.
const soundMade = (server) => {
  server.sound = { ...server.sound, ready: true };
};

describe("the video plays the treated sound", () => {
  test("the page opens on it, with the card closed", async () => {
    await openPage();
    assert.deepEqual($("video").sources, [urlOf("a")]);
    assert.equal(card().hidden, true);
    assert.deepEqual(noticesSince(0), []);
  });

  test("when it could not be made, the page opens on the original sound and says so once", async () => {
    const server = new FakeServer();
    server.sound = soundOf("a", "failed");
    await openPage(server);
    await poll();
    assert.deepEqual($("video").sources, [ORIGINAL_URL]);
    assert.deepEqual(noticesSince(0), [ORIGINAL_FAILED_TEXT]);
    assertShowsError(ORIGINAL_FAILED_TEXT);
  });

  test("when it is still being made, the original sound plays until it is there", async () => {
    const server = new FakeServer();
    server.sound = soundOf("a", "pending");
    await openPage(server);
    assert.deepEqual($("video").sources, [ORIGINAL_URL]);
    soundMade(server);
    await browser.clock.advance(1000);
    assert.deepEqual($("video").sources, [ORIGINAL_URL, urlOf("a")]);
  });

  test("a server that names no sound leaves the one that plays", async () => {
    const { server } = await openPage();
    server.sound = null;
    await poll();
    assert.deepEqual($("video").sources, [urlOf("a")]);
    await press($("approve"));
    assert.equal($("confirm-go").disabled, false);
  });

  test("a sound that does not load gives way to the one before it, and counts as not heard", async () => {
    const { server } = await openPage();
    const video = $("video");
    video.currentTime = 4;
    server.claude((s) => { s.sound = soundOf("b"); });
    video.holding = true;
    await poll();
    assert.equal(video.src, urlOf("b"));
    video.failLoad();
    assert.equal(video.src, urlOf("a"));
    video.finishLoad();
    assert.equal(video.currentTime, 4);
    await poll();
    assert.deepEqual(video.sources, [urlOf("a"), urlOf("b"), urlOf("a")]); // it is not tried again
    await press($("approve"));
    assert.equal($("confirm-unheard").hidden, false);
    assert.equal($("confirm-go").disabled, false);
  });
});

describe("the voice card", () => {
  test("聲音 opens it: each item is a labelled group of options with the one in use pressed, and its hint", async () => {
    const { server } = await openPage();
    await openCard();
    assert.equal(card().hidden, false);
    assert.equal($("sound").getAttribute("aria-expanded"), "true");
    const groups = card().querySelectorAll("[role=group]");
    assert.deepEqual(groups.map((group) => group.getAttribute("aria-label")), ["去雜音", "拉近大小聲"]);
    assert.deepEqual(groups.map((group) => group.querySelectorAll("button").map((node) => node.textContent)),
      [["關", "輕", "中"], ["關", "中"]]);
    assert.deepEqual(groups.map((group) => group.querySelectorAll("button").filter(pressed).map((node) => node.textContent)),
      [["中"], ["中"]]);
    assert.deepEqual(card().querySelectorAll(".hint").map((node) => node.textContent),
      ["專業麥克風可以關掉", "小聲的字變清楚，停頓的雜音也會大一點"]);
    assert.equal(isOff(buttonIn(card(), "回到預設")), true);
    await press(buttonIn(card(), "回到預設"));
    assert.deepEqual(server.sent("POST api/change"), []);
    assert.equal(cardState(), "");
  });

  test("聲音 again, Escape and a press outside close it; a press on the player does not", async () => {
    await openPage();
    await openCard();
    await openCard();
    assert.equal(card().hidden, true);
    assert.equal($("sound").getAttribute("aria-expanded"), "false");
    await openCard();
    browser.document.fire(new FakeEvent("keydown", { key: "Escape" }));
    assert.equal(card().hidden, true);
    assertSame(focused(), $("sound"), "the focus");
    await openCard();
    const left = browser.document.createElement("section"); // the box of the player, which index.html has them in
    left.className = "left";
    browser.document.body.append(left);
    left.append($("player"), $("play"), $("track"), $("sound"), card());
    for (const inside of [optionOf("去雜音", "輕"), $("player"), $("play"), $("track"), $("sound")]) {
      inside.dispatchEvent(new FakeEvent("pointerdown"));
      assert.equal(card().hidden, false, String(inside));
    }
    $("sentences").dispatchEvent(new FakeEvent("pointerdown"));
    assert.equal(card().hidden, true);
  });

  test("it and the popover close each other", async () => {
    await openPage();
    await press(row("s02").querySelector(".more"));
    await openCard();
    assert.equal($("pop").hidden, true);
    assert.equal(card().hidden, false);
    await press(row("s02").querySelector(".more"));
    assert.equal($("pop").hidden, false);
    assert.equal(card().hidden, true);
  });

  test("an option sends the change; the old sound goes on until the new one is there", async () => {
    const { server } = await openPage();
    await openCard();
    await press(optionOf("拉近大小聲", "關"));
    assert.deepEqual(server.sent("POST api/change"),
      [{ version: "v1", change: { type: "voice", item: "even", value: "off" } }]);
    assert.equal(pressed(optionOf("拉近大小聲", "關")), true);
    assert.equal(pressed(optionOf("拉近大小聲", "中")), false);
    assert.equal(cardState(), "正在換聲音…");
    assert.deepEqual($("video").sources, [urlOf("a")]);
    await browser.clock.advance(1000);
    assert.equal(cardState(), "正在換聲音…");
    soundMade(server);
    await browser.clock.advance(1000); // while a sound is being made, the page asks every second
    assert.deepEqual($("video").sources, [urlOf("a"), urlOf("b")]);
    assert.equal(cardState(), "");
    const asked = server.sent("GET api/state").length;
    await browser.clock.advance(2000);
    assert.equal(server.sent("GET api/state").length, asked); // and every three seconds again
    assert.deepEqual(noticesSince(0), []);
  });

  test("the option in use sends nothing", async () => {
    const { server } = await openPage();
    await openCard();
    await press(optionOf("去雜音", "中"));
    assert.deepEqual(server.sent("POST api/change"), []);
  });

  test("options pressed one after another end on the sound of the last", async () => {
    const { server } = await openPage();
    await openCard();
    await press(optionOf("拉近大小聲", "關"));
    await press(optionOf("去雜音", "輕"));
    await press(optionOf("去雜音", "關"));
    soundMade(server);
    await browser.clock.advance(1000);
    assert.deepEqual($("video").sources, [urlOf("a"), urlOf("d")]);
    assert.equal(cardState(), "");
  });

  test("回到預設 takes the settings away, and is off once they are the defaults", async () => {
    const server = new FakeServer();
    server.data.voice.value.even = "off";
    server.data.voice.is_default = false;
    await openPage(server);
    await openCard();
    await press(buttonIn(card(), "回到預設"));
    assert.deepEqual(server.sent("POST api/change"), [{ version: "v1", change: { type: "voice", reset: true } }]);
    assert.equal(isOff(buttonIn(card(), "回到預設")), true);
    assert.equal(pressed(optionOf("拉近大小聲", "中")), true);
  });

  test("while a change is on its way the options are off, and 聽原音 is not", async () => {
    const { page, server } = await openPage();
    await openCard();
    optionOf("拉近大小聲", "關").click(); // not settled: the answer is still to come
    assert.equal(page.busy, true);
    assert.equal(isOff(optionOf("去雜音", "關")), true);
    optionOf("去雜音", "關").click(); // and a press on one does nothing
    assert.equal(buttonIn(card(), "聽原音").disabled, false);
    await settle();
    assert.equal(isOff(optionOf("去雜音", "關")), false);
    assert.deepEqual(server.sent("POST api/change").map(({ change }) => change.item), ["even"]);
  });

  test("the keyboard stays on the option it pressed, and Escape takes it back to 聲音", async () => {
    await openPage();
    await openCard();
    for (const node of [optionOf("拉近大小聲", "關"), buttonIn(card(), "回到預設")]) {
      node.focus();
      node.click();
      assertSame(focused(), node, "the focus while the change is saved");
      await settle();
      assertSame(focused(), node, "the focus after it");
    }
    browser.document.fire(new FakeEvent("keydown", { key: "Escape" }));
    assertSame(focused(), $("sound"), "the focus");
  });

  test("a sound that could not be made says so once, the one before it goes on, and the card keeps the text", async () => {
    const { server } = await openPage();
    await openCard();
    await press(optionOf("拉近大小聲", "關"));
    server.sound = { ...server.sound, failed: true };
    await browser.clock.advance(1000);
    await poll();
    assert.deepEqual($("video").sources, [urlOf("a")]);
    assert.deepEqual(noticesSince(0), [SOUND_FAILED_TEXT]);
    assertShowsError(SOUND_FAILED_TEXT);
    assert.equal(cardState(), SOUND_FAILED_TEXT);
    assert.equal(pressed(optionOf("拉近大小聲", "關")), true); // the setting is saved all the same
  });

  test("a sound Claude changed from the chat plays once it is there", async () => {
    const { server } = await openPage();
    server.claude((s) => s.setVoice({ even: "off" }));
    await poll();
    assert.deepEqual(noticesSince(0), [UPDATED_TEXT]);
    assert.deepEqual($("video").sources, [urlOf("a")]);
    soundMade(server);
    await browser.clock.advance(1000);
    assert.deepEqual($("video").sources, [urlOf("a"), urlOf("b")]);
  });

  test("the card closes when the page leaves editing", async () => {
    const { server } = await openPage();
    await openCard();
    server.status = statusOf("approved");
    await poll();
    assert.equal(card().hidden, true);
  });
});

describe("聽原音", () => {
  test("plays the original sound, and the treated one again when pressed again; it changes no setting", async () => {
    const { server } = await openPage();
    await openCard();
    const original = buttonIn(card(), "聽原音");
    assert.equal(pressed(original), false);
    await press(original);
    assert.equal(pressed(original), true);
    await poll();
    assert.deepEqual($("video").sources, [urlOf("a"), ORIGINAL_URL]);
    await press(original);
    assert.equal(pressed(original), false);
    assert.deepEqual($("video").sources, [urlOf("a"), ORIGINAL_URL, urlOf("a")]);
    assert.deepEqual(server.sent("POST api/change"), []);
  });

  for (const [what, name] of [["another option", "關"], ["the option in use", "中"]]) {
    test(`pressing ${what} turns it off: the user hears what they chose`, async () => {
      const { server } = await openPage();
      await openCard();
      await press(buttonIn(card(), "聽原音"));
      await press(optionOf("拉近大小聲", name));
      assert.equal(pressed(buttonIn(card(), "聽原音")), false);
      if (name === "關") soundMade(server);
      await browser.clock.advance(1000);
      assert.equal($("video").src, name === "關" ? urlOf("b") : urlOf("a"));
    });
  }

  test("a sound Claude changes meanwhile does not take it away", async () => {
    const { server } = await openPage();
    await openCard();
    await press(buttonIn(card(), "聽原音"));
    server.claude((s) => { s.sound = soundOf("b"); });
    await poll();
    assert.equal($("video").src, ORIGINAL_URL);
    assert.equal(cardState(), "");
    await press(buttonIn(card(), "聽原音"));
    assert.equal($("video").src, urlOf("b"));
  });
});

describe("a change of the sound keeps the place", () => {
  // The page with the sound "b" loading in place of "a", at 4 s after `before`.
  async function swapping(before = () => {}) {
    const { server, page } = await openPage();
    const video = $("video");
    video.currentTime = 4;
    await before(video, page);
    video.holding = true;
    server.sound = soundOf("b");
    await poll();
    assert.equal(video.src, urlOf("b"));
    return { server, page, video };
  }

  test("paused at normal speed it stays paused, at its place", async () => {
    const { video } = await swapping();
    video.finishLoad();
    assert.deepEqual([video.currentTime, video.paused, video.playbackRate], [4, true, 1]);
    assert.equal($("play").textContent, "▶ 播放");
  });

  test("playing at 0.5× in a clip it plays on at 0.5×, and stops where the clip ends", async () => {
    const { page, video } = await swapping(async (node, state) => {
      await press($("slow"));
      await press($("play"));
      state.stopAtReel = 5;
    });
    assert.equal($("play").textContent, "❚❚ 暫停");
    video.finishLoad();
    assert.deepEqual([video.currentTime, video.paused, video.playbackRate], [4, false, 0.5]);
    assert.equal(page.stopAtReel, 5);
    assert.equal($("slow").getAttribute("aria-pressed"), "true");
    video.currentTime = 5;
    video.dispatchEvent(new FakeEvent("timeupdate"));
    assert.equal(video.paused, true);
  });

  test("while it loads, the clock and the playhead stay where they were", async () => {
    const { video } = await swapping();
    video.dispatchEvent(new FakeEvent("timeupdate")); // the browser sends one: the new source is at 0
    assert.equal(video.currentTime, 0);
    assert.equal($("clock").textContent, "0:04.0 / 0:10.0");
    assert.equal($("playhead").style.left, "40%");
  });

  test("a second change while the first loads keeps the place of the first", async () => {
    const { server, video } = await swapping(() => press($("play")));
    server.sound = soundOf("c");
    await poll();
    assert.equal(video.src, urlOf("c"));
    video.finishLoad();
    assert.deepEqual([video.currentTime, video.paused], [4, false]);
  });

  test("a word, 0.5× and ❚❚ pressed while it loads hold once it is there", async () => {
    const { video } = await swapping(() => press($("play")));
    await press(row("s03").querySelector("[data-t]"));
    await press(row("s02").querySelectorAll("[data-t]")[1]);
    await press($("slow"));
    await press($("play"));
    assert.equal($("play").textContent, "▶ 播放");
    video.finishLoad();
    assert.ok(Math.abs(video.currentTime - 2.7) < 0.01, String(video.currentTime));
    assert.deepEqual([video.paused, video.playbackRate], [true, 0.5]);
  });
});

describe("the confirm dialog and the voice", () => {
  test("it names the settings", async () => {
    const server = new FakeServer();
    server.data.voice.text = "拉近大小聲 關、清晰度 多一點";
    await openPage(server);
    await press($("approve"));
    assert.ok($("confirm-body").textContent.includes("聲音：拉近大小聲 關、清晰度 多一點"));
    assert.equal($("confirm-go").disabled, false);
    assert.equal($("confirm-wait").hidden, true);
    assert.equal($("confirm-unheard").hidden, true);
  });

  test("確定 waits for the sound that is being made, until it plays", async () => {
    const { server } = await openPage();
    await openCard();
    await press(optionOf("拉近大小聲", "關"));
    await press($("approve"));
    assert.equal($("confirm-go").disabled, true);
    assert.equal($("confirm-wait").hidden, false);
    await press($("confirm-go"));
    assert.deepEqual(server.sent("POST api/approve"), []);
    $("video").holding = true;
    soundMade(server);
    await browser.clock.advance(1000);
    assert.equal($("confirm-go").disabled, true);
    $("video").finishLoad();
    assert.equal($("confirm").open, true);
    assert.equal($("confirm-go").disabled, false);
    assert.equal($("confirm-wait").hidden, true);
    await press($("confirm-go"));
    assert.deepEqual(server.sent("POST api/approve"), [{ version: "v2" }]);
  });

  test("a sound that could not be made does not stop 確定, and the dialog says it was not heard", async () => {
    const { server } = await openPage();
    await openCard();
    await press(optionOf("拉近大小聲", "關"));
    await press($("approve"));
    assert.equal($("confirm-unheard").hidden, true);
    server.sound = { ...server.sound, failed: true };
    await browser.clock.advance(1000);
    assert.equal($("confirm-go").disabled, false);
    assert.equal($("confirm-wait").hidden, true);
    assert.equal($("confirm-unheard").hidden, false);
  });
});
