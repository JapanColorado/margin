// The whole in-memory API (VITE_MOCK=1): Stages 0-1 from mock.ts, Stage 2 from mock_learn.ts,
// Stage 3 from mock_stage3.ts.
import type { Api } from "./types";
import { mockCore } from "./mock";
import { mockLearn, withSessionBookkeeping } from "./mock_learn";
import { mockStage3 } from "./mock_stage3";

const assembled: Api = { ...mockCore, ...mockLearn, ...mockStage3, ...withSessionBookkeeping({ ...mockCore, ...mockStage3 }) };

// The fixtures signal an error by throwing on the spot. The HTTP client never does that: it
// returns a rejected promise. Make the mock behave the same, so `api.x().then(ok, failed)`
// works against either.
function rejecting(api: Api): Api {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(api) as [keyof Api, (...args: unknown[]) => unknown][]) {
    out[name] =
      name === "pageImageUrl"
        ? fn
        : (...args: unknown[]) => {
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
