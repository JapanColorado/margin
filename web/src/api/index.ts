import { needSignIn, needToken, setAuthCall, SignedOutError } from "./auth";
import { httpApi } from "./client";
import { getView, putView, staleSince, VIEWED } from "../offline/views";
import { Api, ApiError, ReaderAnswerResponse, ReaderUnit } from "./types";

// `VITE_MOCK=1` swaps the HTTP client for in-memory fixtures (see mock_api.ts and the mock*.ts
// files it assembles). The mock modules are only loaded in that case, so they never ship in a
// normal build.
export const MOCK = import.meta.env.VITE_MOCK === "1";

let impl: Api = httpApi;
// A stand-in for the server while practice runs from an offline batch (src/offline/api.ts).
// It implements only what Practice needs; anything else answers "not available offline".
let override: Partial<Api> | null = null;

export async function initApi(): Promise<void> {
  if (MOCK) {
    const mod = await import("./mock_api");
    impl = mod.mockApi;
  }
  setAuthCall((token) => impl.auth(token));
}

/**
 * Route every `api.x()` call to `o` instead of the server (null: back to the server). Used by
 * offline practice, which runs the same components against an Api built from the batch.
 */
export function setApiOverride(o: Partial<Api> | null): void {
  override = o;
}

/** The server itself, whatever override is active (the offline code downloads and syncs through it). */
export const serverApi: Api = new Proxy({} as Api, {
  get(_t, prop: string) {
    return wrap(impl as unknown as Record<string, unknown>, prop);
  },
});

const notOffline = () => Promise.reject(new ApiError(0, "This needs the server, and the device is offline."));

// Methods that answer at once (no request), and the two the token prompt itself uses.
const PLAIN = new Set(["pageImageUrl", "readerFigureUrl", "auth", "authState"]);

function wrap(target: Record<string, unknown>, prop: string): unknown {
  const fn = target[prop];
  if (typeof fn !== "function" || PLAIN.has(prop)) return fn;
  const viewed = VIEWED.has(prop);
  return (...args: unknown[]) => {
    const call = (): Promise<unknown> => {
      try {
        return Promise.resolve((fn as (...a: unknown[]) => unknown).apply(target, args));
      } catch (e) {
        return Promise.reject(e);
      }
    };
    // 401: the server has an access token configured and this client does not hold it. Ask for
    // it once (every request that hits a 401 meanwhile waits on the same prompt), then retry.
    // A Cloudflare Access login that has expired: say so over the whole screen (SignInGate).
    // A page kept as last seen (offline/views.ts): stored as it arrives, given back (marked
    // stale) when the server cannot be reached at all; never in place of a sign-in.
    const out = call().catch((e) => {
      if (e instanceof ApiError && e.status === 401) return needToken().then(call);
      if (e instanceof SignedOutError) needSignIn();
      else if (viewed && e instanceof ApiError && e.status === 0) {
        return getView(prop, args).then(
          (v) => {
            if (v === undefined) throw e;
            return v;
          },
          () => {
            throw e;
          },
        );
      }
      throw e;
    });
    if (!viewed) return out;
    return out.then((v) => {
      if (staleSince(v) === null) void putView(prop, args, v).catch(() => undefined);
      return v;
    });
  };
}

// Answers given online, for the questions kept for offline practice (offline/store.ts): one
// answered here since the batch was made is skipped there.
const ANSWERS: Record<string, string> = { answer: "item", answerCard: "card", revealCard: "card" };
let answeredOnline: ((key: string) => void) | null = null;
export function onAnsweredOnline(fn: (key: string) => void): void {
  answeredOnline = fn;
}

// The Reader online, for the sections kept for offline reading (offline/reading.ts): one opened,
// answered or finished here since it was kept takes the server's view, so it is not asked again there.
const READER: Record<string, (r: unknown) => ReaderUnit> = {
  readerUnit: (r) => r as ReaderUnit,
  readerAnswer: (r) => (r as ReaderAnswerResponse).unit,
  readerDone: (r) => r as ReaderUnit,
};
let readOnline: ((unit: ReaderUnit) => void) | null = null;
export function onReadOnline(fn: (unit: ReaderUnit) => void): void {
  readOnline = fn;
}

// A stable object whose methods always forward to the active implementation.
export const api: Api = new Proxy({} as Api, {
  get(_t, prop: string) {
    if (override) {
      const own = (override as Record<string, unknown>)[prop];
      if (own !== undefined) return own;
      // Building an image URL needs no request: the server's own answer stands.
      return prop === "pageImageUrl" || prop === "readerFigureUrl" ? (impl as unknown as Record<string, unknown>)[prop] : notOffline;
    }
    const fn = wrap(impl as unknown as Record<string, unknown>, prop);
    const side = ANSWERS[prop];
    const read = READER[prop];
    if ((!side && !read) || typeof fn !== "function") return fn;
    return (...args: unknown[]) =>
      (fn as (...a: unknown[]) => Promise<unknown>)(...args).then((r) => {
        if (side) answeredOnline?.(`${side}:${args[0]}`);
        if (read && r) readOnline?.(read(r));
        return r;
      });
  },
});

export * from "./types";
