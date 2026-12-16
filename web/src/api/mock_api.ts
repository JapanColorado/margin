// The whole in-memory API (VITE_MOCK=1): books, the map and items from mock.ts; Today, Practice,
// the plan and settings from mock_learn.ts; the Reader from mock_reader.ts; the grading record, the
// token and push from mock_stage4.ts; the offline batch and its sync from mock_offline.ts; the
// starter textbooks and the first-run guide from mock_starters.ts; the memory model's parameters
// from mock_memory.ts; cards, decks, rewards and card statistics from mock_cards.ts; note types
// from mock_notetypes.ts; chats, the Reader's highlights and notes from mock_chat.ts; the
// Questions page's additions (select-all, error reports, undoing a rewrite) from mock_questions.ts,
// drafts by Claude from mock_drafts.ts, Anki migrations from mock_anki.ts, and web books and
// read-aloud from mock_audio.ts.
import { SignedOutError } from "./auth";
import { Api, ApiError } from "./types";
import { mockCore } from "./mock";
import { mockConfig, mockLearn, withPracticeBookkeeping } from "./mock_learn";
import { mockStage4, tokenHeld, tokenRequired } from "./mock_stage4";
import { mockOffline } from "./mock_offline";
import { mockStarters } from "./mock_starters";
import { mockMemory } from "./mock_memory";
import { installReading, mockMarking, mockReader } from "./mock_reader";
import { mockCards } from "./mock_cards";
import { mockNoteTypes } from "./mock_notetypes";
import { mockChat } from "./mock_chat";
import { mockQuestions } from "./mock_questions";
import { mockDrafts } from "./mock_drafts";
import { mockAnki } from "./mock_anki";
import { mockAudio } from "./mock_audio";

installReading();
const online = { ...mockCore, ...mockLearn, ...mockConfig, ...mockStage4, ...mockStarters, ...mockMemory, ...mockReader, ...mockMarking, ...mockCards, ...mockNoteTypes, ...mockChat, ...mockQuestions, ...mockDrafts, ...mockAnki, ...mockAudio, ...withPracticeBookkeeping(mockCore) };
const assembled: Api = { ...online, ...mockOffline(online as unknown as Api) };

// The fixtures signal an error by throwing on the spot. The HTTP client never does that: it
// returns a rejected promise. Make the mock behave the same, so `api.x().then(ok, failed)`
// works against either. Two more things the real server does are imitated here: it cannot be
// reached while the device is offline, and with an access token set it answers 401 without it.
// `?mocksignedout=1` (for the tab) stands for an expired Cloudflare Access login: every call
// fails as client.ts reports it.
let signedOut = false;
try {
  const q = new URLSearchParams(location.search).get("mocksignedout");
  if (q === "1") sessionStorage.setItem("margin.mock.signedout", "1");
  if (q === "0") sessionStorage.removeItem("margin.mock.signedout");
  signedOut = sessionStorage.getItem("margin.mock.signedout") === "1";
} catch {
  /* no storage: never signed out */
}

function rejecting(api: Api): Api {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(api) as [keyof Api, (...args: unknown[]) => unknown][]) {
    out[name] =
      name === "pageImageUrl" || name === "readerFigureUrl"
        ? fn
        : (...args: unknown[]) => {
            if (typeof navigator !== "undefined" && navigator.onLine === false) return Promise.reject(new ApiError(0, "This device is offline."));
            if (signedOut) return Promise.reject(new SignedOutError());
            if (name !== "auth" && name !== "authState" && tokenRequired() && !tokenHeld()) return Promise.reject(new ApiError(401, "This server needs its access token."));
            try {
              return fn(...args);
            } catch (e) {
              return Promise.reject(e);
            }
          };
  }
  return out as unknown as Api;
}

export const mockApi: Api = rejecting(assembled);

// For the smoke tests (e2e/): a way to move the fixtures along without clicking through every
// screen, and to see what a screen sent. This module is only ever loaded in a mock build.
(window as unknown as { __marginMock?: Api }).__marginMock = mockApi;
