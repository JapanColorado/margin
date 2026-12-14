// The access token. When the server has `server.token` set, every /api call except /api/auth
// answers 401 without it. The api proxy (index.ts) then calls needToken(): one prompt opens
// (components/TokenGate.tsx), every request that failed waits on it, and each is retried once
// the server has accepted a token (it answers with an HttpOnly cookie).
import { useSyncExternalStore } from "react";
import { ApiError } from "./types";

export interface TokenGateState {
  open: boolean;
  busy: boolean;
  error: string | null;
}

let state: TokenGateState = { open: false, busy: false, error: null };
const listeners = new Set<() => void>();
let waiting: (() => void)[] = [];
let authCall: (token: string) => Promise<unknown> = () => Promise.reject(new Error("not ready"));

function set(next: Partial<TokenGateState>) {
  state = { ...state, ...next };
  for (const fn of listeners) fn();
}

/** index.ts hands in POST /api/auth of the active implementation (HTTP or mock). */
export function setAuthCall(fn: (token: string) => Promise<unknown>): void {
  authCall = fn;
}

/** Resolves once a token has been accepted. Opens the prompt if it is not open already. */
export function needToken(): Promise<void> {
  return new Promise<void>((resolve) => {
    waiting.push(resolve);
    if (!state.open) set({ open: true, error: null });
  });
}

/** Called by the prompt. A wrong token keeps it open and says so. */
export async function submitToken(token: string): Promise<void> {
  if (state.busy) return;
  set({ busy: true, error: null });
  try {
    await authCall(token);
    const resume = waiting;
    waiting = [];
    set({ open: false, busy: false, error: null });
    for (const fn of resume) fn();
  } catch (e) {
    const wrong = e instanceof ApiError && e.status === 401;
    set({ busy: false, error: wrong ? "That is not the access token." : e instanceof Error ? e.message : String(e) });
  }
}

export function useTokenGate(): TokenGateState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
}

// ---------------------------------------------------------------- signed out (Cloudflare Access)

// Behind Cloudflare Access (docs/reference.md, section 5), the login in front of the server can expire while
// the page is open. The server is then never reached: Access answers instead, with a redirect to its
// login page, and client.ts reports that as a SignedOutError. The api proxy (index.ts) then calls
// needSignIn(), which opens components/SignInGate.tsx. Signing in again is a page load (the login is
// Cloudflare's page, on its own origin), so nothing waits on it; the failed call fails.
export class SignedOutError extends ApiError {
  constructor() {
    super(0, "Your sign-in has expired. Sign in again to carry on.");
  }
}

let signedOut = false;
const signInListeners = new Set<() => void>();

export function needSignIn(): void {
  if (signedOut) return;
  signedOut = true;
  for (const fn of signInListeners) fn();
}

export function useSignInGate(): boolean {
  return useSyncExternalStore(
    (fn) => {
      signInListeners.add(fn);
      return () => signInListeners.delete(fn);
    },
    () => signedOut,
  );
}
