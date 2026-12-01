// The Reader's rules without a server: how a unit reads given the answers so far (what a predict
// stop holds back, which step of a faded problem is asked, which are locked), and how one answer
// is graded. The server does this in api/reader.py; this is a port of it, used by the mock
// (api/mock_reader.ts) and by an offline session, which rebuilds the whole unit from a bundle's
// view and its sealed key (`fullFromBundle`).
import type { GraphAnswer, ItemView } from "../api";
import { graphCorrect, isCorrect, parseAnswer } from "../lib/grading";
import type { ReaderAnswerBody, ReaderAnswerKey, ReaderResult, ReaderStop, ReaderTextBlock, ReaderUnit, ReaderUnitKey } from "../api";

// ---------- a unit with nothing held back ----------

export interface FullQuestionStop {
  id: number;
  kind: "recall" | "predict";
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
export interface FullTryStop {
  id: null;
  kind: "try";
  after_block: number;
  node_id: number;
  node_name: string;
  item_id: number;
}
export type FullStop = FullQuestionStop | FullLadderStop | FullTryStop;

/** Everything the server keeps for a unit: every block, every step's working, every key. */
export interface FullUnit {
  base: Omit<ReaderUnit, "blocks" | "stops">;
  blocks: ReaderTextBlock[];
  stops: FullStop[];
  keys: Record<string, ReaderAnswerKey>;
}

/** The answers given so far, by item id (the last one counts). */
export type Results = ReadonlyMap<number, ReaderResult>;

/** The unit as the learner may see it now: the server's `unit_view`. */
export function viewOf(full: FullUnit, results: Results, tryDone: (itemId: number) => boolean): ReaderUnit {
  const hidden = new Map<number, number>();
  const stops: ReaderStop[] = [];
  for (const s of full.stops) {
    if (s.kind === "try") {
      stops.push({ id: null, kind: "try", after_block: s.after_block, reveal_to: null, node_id: s.node_id, node_name: s.node_name, item_id: s.item_id, done: tryDone(s.item_id) });
      continue;
    }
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
  // The server's order: by block, a simulation after anything else placed at the same block.
  stops.sort((a, b) => a.after_block - b.after_block || Number(a.kind === "try") - Number(b.kind === "try"));
  const blocks = full.blocks.map((b) => (hidden.has(b.i) ? { i: b.i, type: "hidden" as const, stop_id: hidden.get(b.i) as number } : b));
  return { ...full.base, blocks, stops };
}

/** Rebuild the whole unit on the device from an offline bundle's view and its decoded key. */
export function fullFromBundle(view: ReaderUnit, key: ReaderUnitKey): FullUnit {
  const { blocks: _b, stops: _s, ...base } = view;
  const blocks = view.blocks.map((b) => {
    if (b.type !== "hidden") return b;
    const held = key.blocks[String(b.i)];
    if (!held) throw new Error(`The bundle holds no text for block ${b.i}.`);
    return held;
  });
  const stops: FullStop[] = view.stops.map((s) => {
    if (s.kind === "try") return { id: null, kind: "try", after_block: s.after_block, node_id: s.node_id, node_name: s.node_name, item_id: s.item_id };
    if (s.kind === "ladder") {
      const keyed = key.ladders[String(s.id)] ?? [];
      return {
        id: s.id,
        kind: "ladder",
        after_block: s.after_block,
        node_id: s.node_id,
        from_block: s.from_block,
        rungs: s.rungs.map((rung, r) => ({
          title: rung.title,
          setup_md: rung.setup_md,
          steps: rung.steps.map((st, k) => ({ name: st.name, work_md: keyed[r]?.[k]?.work_md ?? st.work_md, item: keyed[r]?.[k]?.item ?? st.item })),
        })),
      };
    }
    return { id: s.id, kind: s.kind, after_block: s.after_block, reveal_to: s.reveal_to, node_id: s.node_id, item: s.item };
  });
  return { base, blocks, stops, keys: key.answers };
}

/** The answers a view already carries (given before the bundle was made). */
export function resultsOfView(view: ReaderUnit): Map<number, ReaderResult> {
  const out = new Map<number, ReaderResult>();
  for (const s of view.stops) {
    if ((s.kind === "recall" || s.kind === "predict") && s.result) out.set(s.item.item_id, s.result);
    if (s.kind === "ladder") for (const r of s.rungs) for (const st of r.steps) if (st.item && st.result) out.set(st.item.item_id, st.result);
  }
  return out;
}

/** Every question of a unit (stops and the asked steps of its faded problems), by item id. */
export function questionsOf(full: FullUnit): Map<number, { item: ItemView; nodeId: number | null }> {
  const out = new Map<number, { item: ItemView; nodeId: number | null }>();
  for (const s of full.stops) {
    if (s.kind === "recall" || s.kind === "predict") out.set(s.item.item_id, { item: s.item, nodeId: s.node_id });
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
    if ((s.kind === "recall" || s.kind === "predict") && s.item.item_id === itemId) return true;
    if (s.kind === "ladder") for (const r of s.rungs) for (const st of r.steps) if (st.item?.item_id === itemId) return st.state === "ask" || st.state === "done";
  }
  return false;
}

// ---------- grading one answer ----------

/** An answer that cannot be read: the server's 422. */
export class ReaderAnswerError extends Error {}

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
