// Mock of the memory model's parameters (System page). It starts on the defaults with enough
// history to fit; a fit takes a moment and nudges a few weights, a reset puts the defaults back.

import { Api, MemoryModel } from "./types";
import { delay, fail, iso } from "./mock";

const DEFAULTS = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912,
  0.0658, 0.1542,
];

const state: MemoryModel = {
  reviews: 640,
  min_reviews: 512,
  nodes: 38,
  fitted: false,
  fitted_at: null,
  fitted_reviews: null,
  parameters: [...DEFAULTS],
  optimizer_available: true,
  running: false,
};

export const mockMemory: Pick<Api, "memoryModel" | "fitMemoryModel" | "resetMemoryModel"> = {
  memoryModel: () => delay(state),
  fitMemoryModel: () => {
    if (state.reviews < state.min_reviews) {
      return fail(409, `Not enough history to fit yet: ${state.reviews} reviews so far, and a fit needs ${state.min_reviews}.`);
    }
    Object.assign(state, {
      fitted: true,
      fitted_at: iso(),
      fitted_reviews: state.reviews,
      parameters: DEFAULTS.map((w, i) => (i === 2 ? w * 1.4 : i === 20 ? 0.21 : w)),
    });
    return delay({ ...state, replayed: state.nodes }, 1200);
  },
  resetMemoryModel: () => {
    Object.assign(state, { fitted: false, fitted_at: null, fitted_reviews: null, parameters: [...DEFAULTS] });
    return delay({ ...state, replayed: state.nodes }, 400);
  },
};
