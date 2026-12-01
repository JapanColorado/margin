// Figures for the mock's graph questions and the numeric item that carries a drawing: the
// supply-and-demand diagrams of an economics chapter, as the server would serve them (data,
// already normalised). Labels are neutral letters wherever a label would name the answer, and
// mark ids say nothing either: the key is never in what an item serves.
//
//   Demand          P = 100 - 2Q
//   Supply          P = 10 + Q           market clears at Q = 30, P = 40
//   With a tax of 15 collected from sellers, supply is P = 25 + Q: Q = 25, buyers pay 50,
//   sellers keep 35. A = consumer surplus, B = tax revenue, C = producer surplus, D = the
//   deadweight loss.
import type { Figure, GraphReveal } from "./types";

const axes = { x: { label: "Quantity (units)", min: 0, max: 50 }, y: { label: "Price (dollars)", min: 0, max: 100 } };
const line = (f: (q: number) => number, q0: number, q1: number): [number, number][] => [
  [q0, f(q0)],
  [q1, f(q1)],
];
const demand = { id: "d", label: "Demand", points: line((q) => 100 - 2 * q, 0, 50), style: "solid" as const, group: null };
const supply = { id: "s", label: "Supply", points: line((q) => 10 + q, 0, 50), style: "solid" as const, group: "s" };

/** The tax wedge with its four areas lettered A to D. */
export const TAX_FIGURE: Figure = {
  ...axes,
  curves: [demand, supply, { id: "st", label: "Supply with the tax", points: line((q) => 25 + q, 0, 50), style: "dashed", group: "s" }],
  points: [],
  regions: [
    {
      id: "r1",
      label: "A",
      polygon: [
        [0, 100],
        [0, 50],
        [25, 50],
      ],
    },
    {
      id: "r2",
      label: "B",
      polygon: [
        [0, 50],
        [25, 50],
        [25, 35],
        [0, 35],
      ],
    },
    {
      id: "r3",
      label: "C",
      polygon: [
        [0, 35],
        [25, 35],
        [0, 10],
      ],
    },
    {
      id: "r4",
      label: "D",
      polygon: [
        [25, 50],
        [30, 40],
        [25, 35],
      ],
    },
  ],
};

/** Demand and supply alone. */
export const CROSS_FIGURE: Figure = { ...axes, curves: [demand, supply], points: [], regions: [] };

/** Demand and supply with three lettered points: one on each curve, one where they cross. */
export const POINTS_FIGURE: Figure = {
  ...CROSS_FIGURE,
  points: [
    { id: "p1", label: "A", x: 15, y: 70 },
    { id: "p2", label: "B", x: 30, y: 40 },
    { id: "p3", label: "C", x: 40, y: 50 },
  ],
};

/** Two demand curves through one point: A flat (elastic there), B steep. */
export const ELASTIC_FIGURE: Figure = {
  x: { label: "Quantity (cups a day)", min: 0, max: 100 },
  y: { label: "Price (dollars)", min: 0, max: 20 },
  curves: [
    { id: "c1", label: "Demand A", points: line((q) => 15 - 0.1 * q, 0, 100), style: "solid", group: null },
    { id: "c2", label: "Demand B", points: line((q) => 35 - 0.5 * q, 30, 70), style: "solid", group: null },
  ],
  points: [{ id: "m", label: "P", x: 50, y: 10 }],
  regions: [],
};

/** A frost: supply moves left (up), to P = 25 + Q; the market now clears at Q = 25, P = 50. */
export const SHIFT_REVEAL: GraphReveal = {
  correct: { curve: "s", direction: "left" },
  figure_after: {
    ...axes,
    curves: [
      demand,
      { id: "s", label: "Supply", points: line((q) => 25 + q, 0, 50), style: "solid", group: "s" },
      { id: "s__before", label: "Supply (before)", points: supply.points, style: "dashed", group: "s" },
    ],
    points: [{ id: "e", label: "New equilibrium", x: 25, y: 50 }],
    regions: [],
  },
};

/** Where the market clears, marked. */
export const PLACE_REVEAL: GraphReveal = {
  correct: { x: 30, y: 40 },
  figure_after: { ...CROSS_FIGURE, points: [{ id: "e", label: "Equilibrium", x: 30, y: 40 }] },
};

export const FIGURE_JS = `function figure(params) {
  const D = (q) => 100 - 2 * q, S = (q) => 10 + q;
  return { x: { label: "Quantity (units)", min: 0, max: 50 }, y: { label: "Price (dollars)", min: 0, max: 100 },
    curves: [{ id: "d", label: "Demand", points: SimCore.plot(D, 0, 50, 2) }, { id: "s", label: "Supply", points: SimCore.plot(S, 0, 50, 2) }] };
}`;
