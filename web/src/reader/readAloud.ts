// Reading aloud (docs/design.md, "Read aloud"): the player behind the Reader's read-aloud bar.
//
// One player for the whole app, outside any page, so that it keeps going from one section to the
// next (it turns the page itself) and with the screen off. A section is read from its narration
// (GET /api/reader/units/{id}/narration): its sentences, where each is in the book's blocks, and,
// once the book has been rendered on Colab, an Opus file per section with the time of every
// sentence and word. Without one the device's own voice reads it: the browser's speechSynthesis,
// or in the Android app its TextToSpeech (a WebView has no speechSynthesis), through the bridge.
//
// What is read: the section's sentences in order, from the first one on screen. A sentence of a
// passage a question still holds back (`held`) is skipped, and the reading pauses where the page
// stops at a question not answered yet. At a section's end it is marked read and the next one is
// opened and read; at the chapter's end the reading stops.
//
// Lock-screen and notification controls: the Media Session API in a browser, the app's own media
// session in the Android app (media.state / media.command, lib/native.ts).
import { useSyncExternalStore } from "react";
import { api, type AudioTimes, type NarrationSentence, type ReaderUnit, type UnitNarration } from "../api";
import { errText } from "../lib/format";
import { inApp, onNative, sendNative } from "../lib/native";

export type ReadPhase = "idle" | "loading" | "playing" | "paused" | "error";
/** audio: the rendered file; speech: this device's voice; native: the Android app's voice. */
export type ReadMode = "audio" | "speech" | "native";

export interface ReadState {
  phase: ReadPhase;
  mode: ReadMode | null;
  unit: ReaderUnit | null;
  narration: UnitNarration | null;
  /** The sentence being read (index into narration.sentences), or -1. */
  sentence: number;
  /** The word being read (index into that sentence's words), or -1. */
  word: number;
  /** Why it stopped by itself (a question to answer, the chapter's end). */
  note: string | null;
  error: string | null;
  /** Speed (1 is the voice's own) and Skip silence, from Settings → Read aloud. */
  speed: number;
  skip: boolean;
  voice: string;
}

const IDLE: ReadState = { phase: "idle", mode: null, unit: null, narration: null, sentence: -1, word: -1, note: null, error: null, speed: 2.3, skip: true, voice: "af_heart" };

let state: ReadState = IDLE;
const subs = new Set<() => void>();
function set(patch: Partial<ReadState>): void {
  state = { ...state, ...patch };
  subs.forEach((f) => f());
  mediaState();
}

export function useReadAloud(): ReadState {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => void subs.delete(f);
    },
    () => state,
  );
}
export const readState = (): ReadState => state;

// ---------- the page it reads ----------

/** How the player turns the page (set by the Reader, which has the router). */
let navigate: ((path: string) => void) | null = null;
export function setReadNavigate(fn: ((path: string) => void) | null): void {
  navigate = fn;
}
/** The unit the player itself is opening (so the Reader does not take it for the reader leaving). */
let opening: number | null = null;
export const openingUnit = (): number | null => opening;

/** The block's element in the page, if the page shows the unit and the block (not past an open question). */
function blockEl(unitId: number, i: number): HTMLElement | null {
  const el = document.querySelector<HTMLElement>(`article.reader[data-unit="${unitId}"] .reader-flow [data-i="${i}"]`);
  return el && !el.closest(".reader-stop") ? el : null;
}
/** The last block the page shows when it stops at a question not answered yet (null: it does not). */
let shownCache = { at: 0, unitId: -1, last: null as number | null };
function lastShown(unitId: number): number | null {
  const now = performance.now();
  if (shownCache.unitId === unitId && now - shownCache.at < 300) return shownCache.last;
  const art = document.querySelector(`article.reader[data-unit="${unitId}"]`);
  let last: number | null = null;
  if (art && art.querySelector('.reader-stop[data-dealt="0"]')) {
    last = -1;
    for (const b of art.querySelectorAll<HTMLElement>(".reader-flow [data-i]")) if (!b.closest(".reader-stop")) last = Math.max(last, Number(b.dataset.i));
  }
  shownCache = { at: now, unitId, last };
  return last;
}

/** Can sentence k be read now? held: skip it; stop: the page stops at a question before it. */
function readable(k: number): "yes" | "held" | "stop" {
  const s = state.narration?.sentences[k];
  if (!s || !state.unit) return "stop";
  if (s.held) return "held";
  const last = lastShown(state.unit.id);
  return last !== null && s.block > last ? "stop" : "yes";
}

/** The first sentence on screen (where reading starts when it is asked for). */
function firstOnScreen(n: UnitNarration, unitId: number): number {
  const top = 70;
  if (window.scrollY < 120) return 0; // at the top: from the title
  for (let k = 0; k < n.sentences.length; k++) {
    const el = blockEl(unitId, n.sentences[k].block);
    if (el && el.getBoundingClientRect().bottom > top) return k;
  }
  return 0;
}

const STOPPED_AT_QUESTION = "Paused at a question. Answer it, then press play to read on.";

// ---------- settings ----------

let prefsLoaded = false;
async function loadPrefs(): Promise<void> {
  if (prefsLoaded) return;
  try {
    const c = await api.config();
    const v = (k: string) => c.fields[k]?.value;
    set({ speed: Number(v("read_aloud.speed") ?? 2.3), skip: v("read_aloud.skip_silence") !== false, voice: String(v("read_aloud.voice") ?? "af_heart") });
    prefsLoaded = true;
  } catch {
    // the defaults
  }
}

/** Speed for now and from now on (saved to Settings). */
export function setSpeed(x: number): void {
  const speed = Math.round(Math.min(3, Math.max(0.5, x)) * 10) / 10;
  set({ speed });
  if (state.mode === "audio") applyRate();
  if (state.mode !== "audio" && state.phase === "playing") restartSentence();
  void api.saveConfig({ values: { "read_aloud.speed": speed } }).catch(() => {});
}

/** Skip silence on or off, for now and from now on. */
export function setSkip(skip: boolean): void {
  if (skip === state.skip) return;
  const audio = state.narration?.audio;
  if (state.mode === "audio" && audio) {
    // The same place in the other file: the sentence, and how far into it.
    const from = times(state.skip);
    const to = skip ? audio.skip : audio.plain;
    const t = el().currentTime;
    const k = sentenceAt(from, t);
    let at = t;
    if (k >= 0 && from && to?.sentences[k]) {
      const a = from.sentences[k];
      const f = a.end > a.start ? Math.min(1, Math.max(0, (t - a.start) / (a.end - a.start))) : 0;
      const b = to.sentences[k];
      at = b.start + f * (b.end - b.start);
    }
    set({ skip });
    loadAudio(at, state.phase === "playing");
  } else set({ skip });
  void api.saveConfig({ values: { "read_aloud.skip_silence": skip } }).catch(() => {});
}

// ---------- the rendered audio ----------

let audioEl: HTMLAudioElement | null = null;
function el(): HTMLAudioElement {
  if (audioEl) return audioEl;
  const a = new Audio();
  a.preload = "auto";
  (a as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
  a.addEventListener("timeupdate", () => tick());
  a.addEventListener("ended", () => void unitEnded());
  a.addEventListener("error", () => {
    if (state.mode !== "audio" || !a.getAttribute("src")) return;
    // The file cannot be played: this device's voice reads the section instead, from where it was.
    const k = Math.max(0, state.sentence);
    void startSpeech(k, state.phase === "playing");
  });
  a.addEventListener("pause", () => state.mode === "audio" && state.phase === "playing" && !a.ended && set({ phase: "paused" }));
  a.addEventListener("play", () => state.mode === "audio" && state.phase !== "playing" && set({ phase: "playing", note: null }));
  audioEl = a;
  return a;
}

const times = (skip = state.skip): AudioTimes | null => {
  const a = state.narration?.audio;
  return a ? (skip ? a.skip : a.plain) : null;
};

function sentenceAt(t: AudioTimes | null, at: number): number {
  if (!t) return -1;
  let k = -1;
  for (let i = 0; i < t.sentences.length; i++) {
    if (t.sentences[i].start <= at + 0.02) k = i;
    else break;
  }
  return k;
}

function applyRate(): void {
  const a = state.narration?.audio;
  if (!a) return;
  el().playbackRate = Math.max(0.25, Math.min(4, state.speed / (a.speed || 1)));
}

function loadAudio(at: number, play: boolean): void {
  const a = state.narration?.audio;
  if (!a) return;
  const e = el();
  const src = state.skip ? a.src_skip : a.src;
  if (e.getAttribute("src") !== src) {
    e.src = src;
    e.load();
  }
  applyRate();
  const seek = () => {
    e.currentTime = at;
    applyRate();
  };
  if (e.readyState >= 1) seek();
  else e.addEventListener("loadedmetadata", seek, { once: true });
  if (play) void e.play().catch((err: unknown) => set({ phase: "paused", note: errText(err).includes("user") ? "Press play to start." : null }));
}

let frame = 0;

/** Where the audio is: the sentence and word, skipping what is held back, pausing at a question. */
function tick(): void {
  if (state.mode !== "audio" || !state.narration) return;
  const e = el();
  const t = times();
  const at = e.currentTime;
  const k = sentenceAt(t, at);
  if (k < 0) return;
  const r = readable(k);
  if (r === "held") {
    // On to the next sentence that can be read.
    let j = k + 1;
    while (j < state.narration.sentences.length && readable(j) === "held") j++;
    if (j >= state.narration.sentences.length || !t?.sentences[j]) {
      e.pause();
      void unitEnded();
      return;
    }
    e.currentTime = t.sentences[j].start;
    return;
  }
  if (r === "stop") {
    e.pause();
    e.currentTime = t?.sentences[k]?.start ?? at;
    set({ phase: "paused", sentence: k, word: -1, note: STOPPED_AT_QUESTION });
    return;
  }
  const words = t?.sentences[k]?.words ?? [];
  let w = -1;
  for (const [t0, , idx] of words) {
    if (t0 <= at + 0.02) w = idx;
    else break;
  }
  if (k !== state.sentence || w !== state.word) set({ sentence: k, word: w });
}

function loop(): void {
  cancelAnimationFrame(frame);
  const step = () => {
    if (state.mode === "audio" && state.phase === "playing") tick();
    if (state.phase === "playing") frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
}

// ---------- the device's own voice ----------

let speakingId = 0;
let pauseTimer = 0;
let nativeReady: boolean | null = null;
let nativeWaiters: ((ok: boolean) => void)[] = [];
let wired = false;

function wireNative(): void {
  if (wired) return;
  wired = true;
  onNative((m) => {
    if (m.type === "tts.ready") {
      nativeReady = !!m.ok;
      nativeWaiters.forEach((f) => f(!!m.ok));
      nativeWaiters = [];
    } else if (m.type === "tts.event") {
      const id = Number(String(m.id ?? "").split(":")[0]);
      if (id !== speakingId) return;
      if (m.kind === "range") onBoundary(Number(m.start));
      else if (m.kind === "done") onSpoken();
      else if (m.kind === "error") set({ phase: "error", error: "This device's voice stopped with an error." });
    } else if (m.type === "media.command") {
      const a = String(m.action);
      if (a === "play") resume();
      else if (a === "pause") pause();
      else if (a === "next") skipSentence(1);
      else if (a === "previous") skipSentence(-1);
      else if (a === "stop") stopReading();
      else if (a === "seek" && state.mode === "audio") el().currentTime = Number(m.position_ms) / 1000;
    }
  });
}

/** Does this device have a voice of its own? */
async function deviceVoice(): Promise<ReadMode | null> {
  if (inApp()) {
    wireNative();
    if (nativeReady !== null) return nativeReady ? "native" : null;
    const ok = await new Promise<boolean>((resolve) => {
      nativeWaiters.push(resolve);
      sendNative({ type: "tts.check" });
      setTimeout(() => resolve(false), 4000);
    });
    return ok ? "native" : null;
  }
  return typeof window !== "undefined" && "speechSynthesis" in window ? "speech" : null;
}

function pickVoice(): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices();
  const lang = (navigator.language || "en").slice(0, 2);
  return voices.find((v) => v.lang.startsWith(lang) && v.localService) ?? voices.find((v) => v.lang.startsWith(lang)) ?? null;
}

function speak(k: number): void {
  window.clearTimeout(pauseTimer);
  const n = state.narration;
  if (!n) return;
  while (k < n.sentences.length && readable(k) === "held") k++;
  if (k >= n.sentences.length) {
    void unitEnded();
    return;
  }
  if (readable(k) === "stop") {
    set({ phase: "paused", sentence: k, word: -1, note: STOPPED_AT_QUESTION });
    return;
  }
  const s = n.sentences[k];
  const id = ++speakingId;
  set({ sentence: k, word: -1, phase: "playing", note: null });
  const rate = Math.max(0.5, Math.min(3, state.speed));
  if (state.mode === "native") {
    sendNative({ type: "tts.speak", id: `${id}:${k}`, text: s.text, rate });
    return;
  }
  const synth = window.speechSynthesis;
  synth.cancel();
  const u = new SpeechSynthesisUtterance(s.text);
  u.rate = rate;
  const v = pickVoice();
  if (v) u.voice = v;
  u.onboundary = (e) => {
    if (id === speakingId && e.name === "word") onBoundary(e.charIndex);
  };
  u.onend = () => id === speakingId && onSpoken();
  u.onerror = (e) => {
    if (id !== speakingId || e.error === "interrupted" || e.error === "canceled") return;
    set({ phase: "error", error: "This device's voice could not read it." });
  };
  synth.speak(u);
}

function onBoundary(charIndex: number): void {
  const s = state.narration?.sentences[state.sentence];
  if (!s) return;
  const w = s.words.findIndex(([a, b]) => charIndex >= a && charIndex < b);
  if (w >= 0 && w !== state.word) set({ word: w });
}

function onSpoken(): void {
  if (state.phase !== "playing") return;
  const s = state.narration?.sentences[state.sentence];
  const next = state.sentence + 1;
  // The pause after it, as the rendered audio would have it (pauses are at the voice's own speed).
  pauseTimer = window.setTimeout(() => state.phase === "playing" && speak(next), Math.round(((s?.pause ?? 0.12) * 1000) / Math.max(1, state.speed / 1.3)));
}

function stopSpeech(): void {
  speakingId++;
  window.clearTimeout(pauseTimer);
  if (state.mode === "native") sendNative({ type: "tts.stop" });
  else if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
}

function restartSentence(): void {
  if (state.mode === "audio") return;
  stopSpeech();
  speak(Math.max(0, state.sentence));
}

async function startSpeech(k: number, play: boolean): Promise<void> {
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute("src");
  }
  const mode = await deviceVoice();
  if (!mode) {
    set({ phase: "error", mode: null, error: "This section has no rendered audio, and this device has no voice of its own to read it with. Render the book on Colab from its page." });
    return;
  }
  set({ mode, sentence: k, word: -1 });
  if (play) speak(k);
  else set({ phase: "paused" });
}

// ---------- reading a unit ----------

let startedAt = 0;
let seq = 0;
/** The next unit's narration, fetched a little ahead. */
let ahead: { unitId: number; n: Promise<UnitNarration> } | null = null;

/** Read a unit aloud, from sentence `from` (default: the first on screen). */
export async function readUnit(unit: ReaderUnit, from?: number): Promise<void> {
  const mine = ++seq;
  stopSpeech();
  if (audioEl) audioEl.pause();
  set({ phase: "loading", unit, narration: null, sentence: -1, word: -1, note: null, error: null });
  await loadPrefs();
  let n: UnitNarration;
  try {
    n = ahead && ahead.unitId === unit.id ? await ahead.n : await api.unitNarration(unit.id);
  } catch (e) {
    if (mine === seq) set({ phase: "error", error: errText(e) });
    return;
  }
  if (mine !== seq) return;
  ahead = unit.next_unit_id !== null ? { unitId: unit.next_unit_id, n: api.unitNarration(unit.next_unit_id) } : null;
  ahead?.n.catch(() => {});
  const k = Math.min(from ?? firstOnScreen(n, unit.id), Math.max(0, n.sentences.length - 1));
  startedAt = Date.now();
  set({ narration: n, sentence: k, word: -1 });
  if (!n.sentences.length) {
    void unitEnded();
    return;
  }
  if (n.audio) {
    set({ mode: "audio", phase: "playing" });
    loadAudio(times()?.sentences[k]?.start ?? 0, true);
    loop();
  } else await startSpeech(k, true);
}

export function pause(): void {
  if (state.phase !== "playing") return;
  if (state.mode === "audio") el().pause();
  else stopSpeech();
  set({ phase: "paused" });
}

export function resume(): void {
  if (!state.unit) return;
  if (state.phase === "error" || !state.narration) {
    void readUnit(state.unit, Math.max(0, state.sentence));
    return;
  }
  if (state.phase === "playing") return;
  const k = Math.max(0, state.sentence);
  if (readable(k) === "stop") {
    set({ note: STOPPED_AT_QUESTION });
    return;
  }
  set({ phase: "playing", note: null });
  if (state.mode === "audio") {
    const e = el();
    if (sentenceAt(times(), e.currentTime) !== k) e.currentTime = times()?.sentences[k]?.start ?? e.currentTime;
    void e.play().catch(() => set({ phase: "paused" }));
    loop();
  } else speak(k);
}

/** The sentence before or after (from its start). */
export function skipSentence(delta: number): void {
  const n = state.narration;
  if (!n) return;
  let k = Math.max(0, state.sentence) + delta;
  while (k >= 0 && k < n.sentences.length && n.sentences[k].held) k += delta < 0 ? -1 : 1;
  k = Math.max(0, Math.min(n.sentences.length - 1, k));
  jumpTo(k);
}

/** Read from sentence k. */
export function jumpTo(k: number): void {
  if (!state.narration) return;
  set({ sentence: k, word: -1, note: null });
  if (state.mode === "audio") {
    const t = times()?.sentences[k];
    if (t) el().currentTime = t.start;
    if (state.phase !== "playing") resume();
  } else {
    stopSpeech();
    speak(k);
  }
}

export function stopReading(): void {
  seq++;
  stopSpeech();
  if (audioEl) {
    audioEl.pause();
    audioEl.removeAttribute("src");
  }
  cancelAnimationFrame(frame);
  ahead = null;
  const keep = { speed: state.speed, skip: state.skip, voice: state.voice };
  state = { ...IDLE, ...keep };
  subs.forEach((f) => f());
  if (inApp()) sendNative({ type: "media.stop" });
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "none";
}

/** The end of a unit: mark it read, then on to the next (or stop at the chapter's end). */
async function unitEnded(): Promise<void> {
  const unit = state.unit;
  if (!unit) return;
  const mine = seq;
  set({ phase: "loading", word: -1 });
  const open = document.querySelector(`article.reader[data-unit="${unit.id}"] .reader-stop[data-dealt="0"]`);
  if (!open) {
    try {
      await api.readerDone(unit.id, Math.round((Date.now() - startedAt) / 1000));
    } catch {
      // marked another time
    }
  }
  if (mine !== seq) return;
  if (unit.next_unit_id === null) {
    set({ phase: "paused", note: "That was the last section of the chapter." });
    return;
  }
  let next: ReaderUnit;
  try {
    next = await api.readerUnit(unit.next_unit_id);
  } catch (e) {
    set({ phase: "error", error: errText(e) });
    return;
  }
  if (mine !== seq) return;
  opening = next.id;
  navigate?.(`/read/${next.id}`);
  await readUnit(next, 0);
  opening = null;
}

// ---------- lock screen and notification ----------

let lastSent = 0;
let lastKey = "";
function mediaState(): void {
  const u = state.unit;
  if (!u || state.phase === "idle") return;
  const playing = state.phase === "playing" || state.phase === "loading";
  const e = audioEl;
  const position = state.mode === "audio" && e ? e.currentTime : 0;
  const duration = state.mode === "audio" && e && isFinite(e.duration) ? e.duration : 0;
  if (inApp()) {
    // Every change of state, and while playing at most every 10 s (the app works out the position between).
    const now = Date.now();
    const key = `${state.phase}|${u.id}|${state.mode}`;
    if (key === lastKey && now - lastSent < 10_000) return;
    lastKey = key;
    lastSent = now;
    sendNative({
      type: "media.state", playing, title: u.title, subtitle: u.chapter_title,
      position_ms: Math.round(position * 1000), duration_ms: Math.round(duration * 1000), rate: state.mode === "audio" && e ? e.playbackRate : 1,
      can_next: true, can_previous: true,
    }); // prettier-ignore
    wireNative();
    return;
  }
  if (!("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  if (ms.metadata?.title !== u.title) {
    ms.metadata = new MediaMetadata({ title: u.title, artist: u.chapter_title, album: "Margin" });
    ms.setActionHandler("play", () => resume());
    ms.setActionHandler("pause", () => pause());
    ms.setActionHandler("stop", () => stopReading());
    ms.setActionHandler("previoustrack", () => skipSentence(-1));
    ms.setActionHandler("nexttrack", () => skipSentence(1));
  }
  ms.playbackState = playing ? "playing" : "paused";
  const now = Date.now();
  if (duration > 0 && e && now - lastSent > 5000) {
    lastSent = now;
    try {
      ms.setPositionState({ duration, position: Math.min(position, duration), playbackRate: e.playbackRate });
    } catch {
      // a position the browser does not accept
    }
  }
}

/** For the highlight: the sentence and its words as the narration has them. */
export function currentSentence(): NarrationSentence | null {
  return state.narration?.sentences[state.sentence] ?? null;
}
