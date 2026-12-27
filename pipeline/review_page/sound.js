// The voice settings of the review page: the 聲音 card, and which sound the video plays. The video plays a copy of the
// review video with the treated voice (media/voice/<id>.mp4), which the server makes anew for each set of settings and
// names in the "sound" of its answers: { id, ready, failed }. While a new one is being made the old one goes on;
// once it is there the video's source is swapped, at the same place, speed and playing state (page.swap). 聽原音 plays
// the review video as it was recorded, and changes no setting.
//
// The items, options and hints of the card come from the server (data.voice). As in editor.js, what this needs from
// review.js comes through connectSound, and importing this module starts nothing.
//
// Setting a video's source puts it at 0, paused and at normal speed until the browser knows the new source
// (loadedmetadata). So nothing else on the page reads or sets those of the video itself: videoTime, seekVideo,
// isPaused, playVideo, pauseVideo, videoRate and setVideoRate do, and during a swap they work on what it will put back.

import { $, button, canChange, el, notify, page } from "./shared.js";

const ORIGINAL_URL = "media/review.mp4"; // the review video with the sound as it was recorded
const PENDING_TEXT = "正在換聲音…";
const FAILED_TEXT = "新的聲音做不出來，現在聽到的還是上一個設定。請回對話請 Claude 看看。";
const ONLY_ORIGINAL_TEXT = "處理過的聲音做不出來，現在聽到的是原音。請回對話請 Claude 看看。"; // no treated one before it

// What review.js gives this module: closePop() (the popover), refreshControls() (the buttons, the card and the confirm
// dialog follow the state) and sendChange(change) (a change of the edit).
let closePop;
let refreshControls;
let sendChange;

export function connectSound(calls) {
  ({ closePop, refreshControls, sendChange } = calls);
}

// ---- the video, also while its source is swapped -----------------------------------------------

export function videoTime() {
  return page.swap ? page.swap.time : $("video").currentTime;
}

export function seekVideo(t) {
  if (page.swap) page.swap.time = t;
  else $("video").currentTime = t;
}

export function isPaused() {
  return page.swap ? !page.swap.playing : $("video").paused;
}

export function playVideo() {
  if (page.swap) page.swap.playing = true;
  else $("video").play()?.catch(() => {});
}

export function pauseVideo() {
  if (page.swap) page.swap.playing = false;
  else $("video").pause();
}

export function videoRate() {
  return page.swap ? page.swap.rate : $("video").playbackRate;
}

export function setVideoRate(rate) {
  if (page.swap) page.swap.rate = rate;
  else $("video").playbackRate = rate;
}

// ---- which sound plays -------------------------------------------------------------------------

// Take the "sound" of an answer of the server (null: it names none, and the one that plays goes on).
export function applySound(sound) {
  page.sound = sound ?? null;
  if (page.sound !== null && page.sound.ready && !page.brokenSounds.has(page.sound.id)) page.treated = page.sound.id;
  chooseSource();
  tellFailure();
}

// Say once that the sound the settings ask for cannot be heard.
function tellFailure() {
  if (!soundUnheard()) {
    page.toldSound = null;
  } else if (page.toldSound !== page.sound.id) {
    page.toldSound = page.sound.id;
    notify(failureText(), true);
  }
}

function failureText() {
  return page.treated === null ? ONLY_ORIGINAL_TEXT : FAILED_TEXT;
}

// Give the video the source it should play: the treated sound, or the original one when the user asked for it or there
// is no treated one yet. A swap that starts during another keeps the place of the first.
function chooseSource() {
  const id = page.original ? null : page.treated;
  const url = id === null ? ORIGINAL_URL : `media/voice/${id}.mp4`;
  if (url === page.source) return;
  page.swap ??= { time: videoTime(), rate: videoRate(), playing: !isPaused() };
  page.source = url;
  $("video").src = url;
}

// The video knows its new source: go on where the old one was.
export function finishSwap() {
  const swap = page.swap;
  if (swap === null) return;
  page.swap = null;
  if (!page.original) page.heard = page.treated;
  if (videoTime() !== swap.time) seekVideo(swap.time);
  setVideoRate(swap.rate);
  if (swap.playing) playVideo();
}

// The new source does not load: play the treated sound before it, or the original one. The one that failed is not
// tried again, and counts as not heard.
export function failSwap() {
  if (page.swap === null || page.original || page.treated === null) return;
  page.brokenSounds.add(page.treated);
  page.treated = page.heard !== null && !page.brokenSounds.has(page.heard) ? page.heard : null;
  chooseSource();
  tellFailure();
}

// Whether the sound the settings ask for is on its way: being made, or loading for the first time.
export function soundPending() {
  const sound = page.sound;
  if (sound === null || soundUnheard()) return false;
  return !sound.ready || (page.swap !== null && !page.original && page.heard !== sound.id);
}

// Whether the user cannot have heard what the settings ask for, because it was not made or does not load.
export function soundUnheard() {
  return page.sound !== null && (page.sound.failed || page.brokenSounds.has(page.sound.id));
}

// ---- the card ----------------------------------------------------------------------------------

export function toggleSoundCard() {
  if (!page.data) return;
  page.soundCard = !page.soundCard;
  if (page.soundCard) closePop();
  renderSound();
}

export function closeSoundCard() {
  if (!page.soundCard) return;
  page.soundCard = false;
  if ($("sound-card").contains(document.activeElement)) $("sound").focus();
  renderSound();
}

// Bring the card up to date. Its elements are made once and then only changed, as this runs on every poll: a new
// element under the mouse would lose the press that is on it.
export function renderSound() {
  const card = $("sound-card");
  card.hidden = !page.soundCard;
  $("sound").setAttribute("aria-expanded", String(page.soundCard));
  if (!page.soundCard) return;
  if (card.children.length === 0) card.append(...cardNodes(page.data.voice.items));
  const { value, is_default: isDefault } = page.data.voice;
  const off = !canChange();
  for (const node of card.querySelectorAll("[data-item]")) {
    const on = value[node.dataset.item] === node.dataset.value;
    node.classList.toggle("on", on);
    node.setAttribute("aria-pressed", String(on));
    setOff(node, off);
  }
  const original = card.querySelector(".sound-original");
  original.classList.toggle("on", page.original);
  original.setAttribute("aria-pressed", String(page.original));
  original.disabled = page.stopped; // it changes no setting, so it works whenever the server is there
  setOff(card.querySelector(".sound-reset"), off || isDefault);
  const text = soundPending() ? PENDING_TEXT : soundUnheard() ? failureText() : "";
  const state = card.querySelector(".sound-state");
  if (state.textContent !== text) state.textContent = text; // a status is read out when it is written
}

// Show a button of the card as off, and leave the press to do nothing (choose, reset). It is not disabled: that would
// take the focus from the option a keyboard user has just pressed, each time the change is saved.
function setOff(node, off) {
  node.setAttribute("aria-disabled", String(off));
}

function cardNodes(items) {
  return [
    el("h4", {}, "聲音"),
    ...items.flatMap((item) => [
      el("div", { class: "sound-item", role: "group", "aria-label": item.label },
        el("span", { class: "lbl" }, item.label),
        item.options.map((option) => button(option.label, { data: { item: item.key, value: option.value } },
          () => choose(item.key, option.value)))),
      el("div", { class: "hint" }, item.hint),
    ]),
    el("div", { class: "sound-state", role: "status" }),
    el("div", { class: "row sound-end" },
      button("聽原音", { class: "btn sound-original" }, () => playOriginal(!page.original)),
      button("回到預設", { class: "btn sound-reset" }, reset)),
  ];
}

function reset() {
  if (canChange() && !page.data.voice.is_default) change({ type: "voice", reset: true });
}

function choose(item, value) {
  if (!canChange()) return;
  if (page.data.voice.value[item] === value) playOriginal(false);
  else change({ type: "voice", item, value });
}

// Change the settings, and stop playing the original sound: the user is to hear what they chose.
function change(what) {
  playOriginal(false);
  sendChange(what);
}

function playOriginal(on) {
  page.original = on;
  chooseSource();
  refreshControls();
}
