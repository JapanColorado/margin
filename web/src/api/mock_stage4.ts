// Mock of the grading record, the access token and push subscriptions. The offline batch and its
// sync live in mock_offline.ts.

import { Api, GradingStats } from "./types";
import { delay, fail, freeAttempts } from "./mock";

const flag = (name: string): string | null => {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
};

// ================================================================ the grading record

// A few weeks of history, plus whatever has been graded and checked since the page loaded.
const GRADING_BASE = { n_graded: 41, n_checked: 12, n_agree: 10, sum_abs: 0.5, n_diffs: 12, n_self_graded: 2 };

function gradingStats(): GradingStats {
  let graded = GRADING_BASE.n_graded;
  let checked = GRADING_BASE.n_checked;
  let agree = GRADING_BASE.n_agree;
  let sumAbs = GRADING_BASE.sum_abs;
  let nDiffs = GRADING_BASE.n_diffs;
  let self = GRADING_BASE.n_self_graded;
  for (const a of freeAttempts.values()) {
    if (a.modelScore !== null) graded++;
    if (!a.check) continue;
    checked++;
    if (a.check.agree) agree++;
    if (a.modelScore !== null) {
      sumAbs += Math.abs(a.modelScore - a.check.own);
      nDiffs++;
    } else self++;
  }
  return { n_graded: graded, n_checked: checked, n_agree: agree, agreement: checked ? agree / checked : null, mean_abs_difference: nDiffs ? sumAbs / nDiffs : null, n_self_graded: self };
}

// ================================================================ the access token

// `?mocktoken=1` (kept in localStorage) makes the mock behave like a server with `server.token`
// set: every call but /api/auth answers 401 until the token below has been posted. The "cookie"
// is a sessionStorage entry, so it lasts as long as the tab.
export const MOCK_TOKEN = "let-me-in";
try {
  const q = new URLSearchParams(location.search).get("mocktoken");
  if (q === "1") localStorage.setItem("margin.mock.token", "1");
  if (q === "0") localStorage.removeItem("margin.mock.token");
} catch {
  /* no storage: no token mode */
}
export const tokenRequired = () => flag("margin.mock.token") === "1";
export const tokenHeld = () => {
  try {
    return sessionStorage.getItem("margin.mock.authed") === "1";
  } catch {
    return false;
  }
};

// ================================================================ push

const devices = new Set<string>();

// ================================================================ the API

export const mockStage4 = {
  grading: () => delay(gradingStats()),

  pushKey: () => delay({ public_key: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U", n_devices: devices.size }),
  pushSubscribe: (subscription) => {
    if (!subscription?.endpoint) fail(422, "The subscription has no endpoint.");
    devices.add(subscription.endpoint as string);
    return delay({ ok: true as const, n_devices: devices.size });
  },
  pushUnsubscribe: (endpoint) => {
    devices.delete(endpoint);
    return delay({ ok: true as const, n_devices: devices.size });
  },
  pushTest: () => delay({ sent: devices.size, n_devices: devices.size }, 400),
  pushDue: () => delay({ due: [], next_at: null }),

  authState: () => delay({ required: tokenRequired(), ok: !tokenRequired() || tokenHeld() }, 30),
  auth: (token) => {
    if (tokenRequired() && token !== MOCK_TOKEN) fail(401, "That is not the access token.");
    try {
      sessionStorage.setItem("margin.mock.authed", "1");
    } catch {
      /* ignore */
    }
    return delay({ ok: true as const, required: tokenRequired() }, 200);
  },

} satisfies Partial<Api>;
