// The Reader's rules without a server: how a unit reads given the answers so far (what a predict
// stop holds back, which step of a faded problem is asked, which are locked), and how one answer
// is graded. The server does this in api/reader.py; this is a port of it, used by the mock
// (api/mock_reader.ts) and by offline reading (offline/reading.ts grades with
// `gradeReaderAnswer`, after `checkReaderAnswer` has refused what the server would refuse).
import type { GraphAnswer, ItemView } from "../api";
import { graphCorrect, graphMarked, isCorrect, parseAnswer } from "../lib/grading";
import type { ReaderAnswerBody, ReaderAnswerKey, ReaderResult, ReaderStop, ReaderTextBlock, ReaderUnit } from "../api";

// ---------- a unit with nothing held back ----------

export interface FullQuestionStop {
  id: number;
  kind: "recall" | "predict" | "example";
  after_block: number;
  reveal_to: number | null;
  node_id: number | null;
  item: ItemView;
}
export interface FullLadderStop {
  id: number;
  kind: "ladder";
  after_block: number;
  node_id: number | null;
  from_block: number;
  rungs: { title: string; setup_md: string; steps: { name: string; work_md: string | null; item: ItemView | null }[] }[];
}
export type FullStop = FullQuestionStop | FullLadderStop;

/** Everything the server keeps for a unit: every block, every step's working, every key. */
export interface FullUnit {
  base: Omit<ReaderUnit, "blocks" | "stops" | "figures_ahead" | "figure_refs" | "book_title">;
  blocks: ReaderTextBlock[];
  stops: FullStop[];
  keys: Record<string, ReaderAnswerKey>;
}

/** The answers given so far, by item id (the last one counts). */
export type Results = ReadonlyMap<number, ReaderResult>;

/** The unit as the learner may see it now: the server's `unit_view`. `chapter`: every unit of its chapter, in order (for figures_ahead). */
export function viewOf(full: FullUnit, results: Results, chapter: FullUnit[] = []): Omit<ReaderUnit, "book_title"> {
  const hidden = new Map<number, number>();
  const stops: ReaderStop[] = [];
  for (const s of full.stops) {
    if (s.kind === "ladder") {
      const rungs = s.rungs.map((rung) => {
        let open = true;
        const steps = rung.steps.map((st) => {
          if (st.item === null) return { name: st.name, state: "shown" as const, work_md: st.work_md, item: null, result: null };
          const result = results.get(st.item.item_id) ?? null;
          if (result) return { name: st.name, state: "done" as const, work_md: st.work_md, item: st.item, result };
          if (open) {
            open = false;
            return { name: st.name, state: "ask" as const, work_md: null, item: st.item, result: null };
          }
          // Its question would show the working of the step before it.
          return { name: st.name, state: "locked" as const, work_md: null, item: null, result: null };
        });
        return { title: rung.title, setup_md: rung.setup_md, steps };
      });
      stops.push({ id: s.id, kind: "ladder", after_block: s.after_block, reveal_to: null, node_id: s.node_id, from_block: s.from_block, rungs });
      continue;
    }
    const result = results.get(s.item.item_id) ?? null;
    if (s.reveal_to !== null && result === null) for (let i = s.after_block + 1; i <= s.reveal_to; i++) hidden.set(i, s.id);
    stops.push({ id: s.id, kind: s.kind, after_block: s.after_block, reveal_to: s.reveal_to, node_id: s.node_id, item: s.item, result });
  }
  // The server's order: by block.
  stops.sort((a, b) => a.after_block - b.after_block);
  const blocks = full.blocks.map((b) => (hidden.has(b.i) ? { i: b.i, type: "hidden" as const, stop_id: hidden.get(b.i) as number } : b));
  return { ...full.base, blocks, stops, figures_ahead: figuresAhead(full, chapter, hidden), figure_refs: figureRefs(full, chapter, hidden, results) };
}

/** api/reader.py::figure_refs, within the chapter (the mock's figures are all in chapter 6): this unit's figure first, then the first in the chapter; none held back by an unanswered prediction. */
function figureRefs(full: FullUnit, chapter: FullUnit[], hidden: Map<number, number>, results: Results): ReaderUnit["figure_refs"] {
  const keys = new Set<string>();
  for (const b of full.blocks) if (!hidden.has(b.i) && b.type !== "figure") for (const k of named(b.md)) keys.add(k);
  const out: ReaderUnit["figure_refs"] = [];
  for (const key of keys) {
    const units = [full, ...chapter.filter((u) => u !== full)];
    for (const u of units) {
      const b = u.blocks.find((x) => x.type === "figure" && labelKey(x.label) === key);
      if (!b) continue;
      const held = u.stops.some((s) => s.kind !== "ladder" && s.reveal_to !== null && !results.has(s.item.item_id) && b.i > s.after_block && b.i <= s.reveal_to);
      if (!held) out.push({ key, unit_id: u.base.id, block: b });
      break;
    }
  }
  return out;
}

/** "as Figure 6.3 shows", "Figures 6.2 and 6.3": the numbers named. */
function named(md: string): string[] {
  const out: string[] = [];
  for (const m of md.matchAll(/\bFigures?\s+(\d+(?:\.\d+)*(?:\s*(?:,|and|&)\s*\d+(?:\.\d+)*)*)/g)) out.push(...(m[1].match(/\d+(?:\.\d+)*/g) ?? []));
  return out;
}
const labelKey = (label: string | null) => label?.match(/\d+(?:\.\d+)*/)?.[0] ?? null;

/** pipeline/reader.py::figures_ahead: a figure the text names that the book printed in a later unit of the chapter, shown after the first body block naming it. */
function figuresAhead(full: FullUnit, chapter: FullUnit[], hidden: Map<number, number>): ReaderUnit["figures_ahead"] {
  const first = new Map<string, number>();
  for (const b of full.blocks) {
    if (hidden.has(b.i) || b.type === "figure" || b.type === "heading" || b.role !== "body") continue;
    for (const k of named(b.md)) if (!first.has(k)) first.set(k, b.i);
  }
  for (const b of full.blocks) if (b.type === "figure") first.delete(labelKey(b.label) ?? "");
  const out: ReaderUnit["figures_ahead"] = [];
  for (const u of chapter) {
    if (u === full || first.size === 0) continue;
    const held = new Set<number>();
    for (const s of u.stops) if (s.kind !== "ladder" && s.reveal_to !== null) for (let i = s.after_block + 1; i <= s.reveal_to; i++) held.add(i);
    for (const b of u.blocks) {
      const k = b.type === "figure" ? labelKey(b.label) : null;
      if (k === null || !first.has(k)) continue;
      const at = first.get(k) as number;
      first.delete(k);
      if (u.base.ord > full.base.ord && !held.has(b.i)) out.push({ after_block: at, unit_id: u.base.id, block: b });
    }
  }
  return out.sort((a, b) => a.after_block - b.after_block);
}

/** Every question of a unit (stops and the asked steps of its faded problems), by item id. */
export function questionsOf(full: FullUnit): Map<number, { item: ItemView; nodeId: number | null }> {
  const out = new Map<number, { item: ItemView; nodeId: number | null }>();
  for (const s of full.stops) {
    if (s.kind !== "ladder") out.set(s.item.item_id, { item: s.item, nodeId: s.node_id });
    if (s.kind === "ladder") for (const r of s.rungs) for (const st of r.steps) if (st.item) out.set(st.item.item_id, { item: st.item, nodeId: s.node_id });
  }
  return out;
}

/**
 * May this question be answered now? Only when it is on the page: a stop's question always is
 * (the page shows it once the reading reaches it), a step only while it is the one asked.
 */
export function askable(view: ReaderUnit, itemId: number): boolean {
  for (const s of view.stops) {
    if (s.kind !== "ladder" && s.item.item_id === itemId) return true;
    if (s.kind === "ladder") for (const r of s.rungs) for (const st of r.steps) if (st.item?.item_id === itemId) return st.state === "ask" || st.state === "done";
  }
  return false;
}

// ---------- grading one answer ----------

/** An answer that cannot be read: the server's 422. */
export class ReaderAnswerError extends Error {}

/**
 * Refuse, before anything is recorded, an answer the server would refuse (its 422s): no option
 * chosen, a number that cannot be read, a graph with nothing marked. Needs no key.
 */
export function checkReaderAnswer(item: ItemView, body: ReaderAnswerBody): void {
  if (body.unknown) return;
  if (item.kind === "choice") {
    if (body.choice_index === undefined || body.choice_index === null) throw new ReaderAnswerError("Choose an option.");
  } else if (item.kind === "graph") {
    if (!item.graph || !graphMarked(item.graph, body.graph as GraphAnswer | undefined)) throw new ReaderAnswerError("Mark your answer on the graph.");
  } else if (item.kind === "numeric") {
    try {
      parseAnswer(body.text ?? "", item.answer?.kind);
    } catch (e) {
      throw new ReaderAnswerError(e instanceof Error ? e.message : String(e));
    }
  } else {
    throw new ReaderAnswerError("A written answer cannot be graded here.");
  }
}

/**
 * Grade one answer against its key: the server's `commit_reader_answer` and `result_view`.
 * "I have no idea" is an answer, wrong, with no note. The note is given only for a wrong answer
 * that is a mistake the author foresaw.
 */
export function gradeReaderAnswer(item: ItemView, key: ReaderAnswerKey, body: ReaderAnswerBody, attemptId: number): ReaderResult {
  let correct = false;
  let value: number | null = null;
  let choice: number | null = null;
  if (!body.unknown) {
    if (item.kind === "choice") {
      if (body.choice_index === undefined || body.choice_index === null) throw new ReaderAnswerError("Choose an option.");
      choice = body.choice_index;
      correct = choice === key.correct_index;
    } else if (item.kind === "graph") {
      if (!item.graph || !item.figure || !key.graph) throw new ReaderAnswerError("This question cannot be graded here.");
      correct = graphCorrect(item.graph, item.figure, key.graph.correct, body.graph as GraphAnswer | undefined);
    } else if (item.kind === "numeric") {
      try {
        value = parseAnswer(body.text ?? "", item.answer?.kind);
      } catch (e) {
        throw new ReaderAnswerError(e instanceof Error ? e.message : String(e));
      }
      correct = key.exact !== null && isCorrect(value, key.exact, key.integer);
    } else {
      throw new ReaderAnswerError("A written answer cannot be graded here.");
    }
  }
  let note: string | null = null;
  if (!correct && !body.unknown) {
    for (const m of key.mistakes) {
      if (item.kind === "choice" && choice !== null && m.option === choice) note = m.why_md;
      else if (item.kind === "numeric" && value !== null && m.value !== null && isCorrect(value, m.value, key.integer)) note = m.why_md;
      if (note) break;
    }
  }
  return {
    attempt_id: attemptId,
    correct,
    unknown: !!body.unknown,
    value,
    choice_index: choice,
    exact: item.kind === "numeric" ? key.exact : null,
    correct_index: item.kind === "choice" ? key.correct_index : null,
    solution_md: key.solution_md,
    note_md: note,
    ...(item.kind === "graph" && key.graph ? { graph: key.graph } : {}),
  };
}
