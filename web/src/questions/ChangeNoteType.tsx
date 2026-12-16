// Change note type (the card browser's bulk action, docs/overview.md "Your own note type"): move the
// selected cards' notes into a note type. Pick one, or have Claude design one for these cards; then
// Claude splits each note's text into the fields (fillNoteType, NOTE_FILL_BATCH notes a request, one
// request at a time), or the fields are filled by hand. Every note is reviewed in a list: its text
// now, the fields as editable boxes; a note Claude's proposal was refused for (a word the card did
// not have, a note making no card) says why and starts empty and unticked. Apply converts the ticked
// notes (convertToNoteType); their cards keep their schedules and history.
import { useMemo, useRef, useState } from "react";
import { api, CardRow, NOTE_FILL_BATCH, NoteFill, NoteTypeRow } from "../api";
import { ErrorNote, Meter, Modal, Spinner } from "../components/controls";
import { plural } from "../lib/format";
import { useAutoGrow } from "../lib/hooks";
import { blank } from "../lib/noteTemplate";
import { AskClaude, NotePreview, Proposal, ProposalBar } from "./NoteTypes";
import { fromDesign, sampleValues, toDraft } from "./noteTypeEdit";
import { reloadNoteTypes, typeLabel, useNoteTypes } from "./noteTypes";

/** At most this many cards at a time (as Improve with Claude). */
const MAX_CARDS = 400;
const ROWS_PER_QUERY = 100;

interface Entry extends NoteFill {
  on: boolean;
  values: Record<string, string>;
}

/** The selected cards' rows, a page of ids at a time. */
async function rowsOf(ids: number[]): Promise<CardRow[]> {
  const out: CardRow[] = [];
  for (let i = 0; i < ids.length; i += ROWS_PER_QUERY) {
    const part = ids.slice(i, i + ROWS_PER_QUERY);
    out.push(...(await api.cards({ q: `qid:${part.join(",")}`, limit: part.length })).cards);
  }
  return out;
}

/** The selection as notes (card groups), in the order first met. */
function groupsOf(rows: CardRow[]): Map<number, CardRow[]> {
  const out = new Map<number, CardRow[]>();
  for (const r of rows) out.set(r.group_id, [...(out.get(r.group_id) ?? []), r]);
  return out;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function ChangeNoteTypeDialog({ cardIds, onClose, onDone }: { cardIds: number[]; onClose: () => void; onDone: (msg: string) => void }) {
  const noteTypes = useNoteTypes();
  const [target, setTarget] = useState<number | "design" | null>(null);
  const [made, setMade] = useState<NoteTypeRow | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [step, setStep] = useState<"pick" | "filling" | "review">("pick");
  const [progress, setProgress] = useState<[number, number]>([0, 0]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const tooMany = cardIds.length > MAX_CARDS;
  const nt = (typeof target === "number" ? (noteTypes.find((n) => n.id === target) ?? (made?.id === target ? made : null)) : null) ?? null;

  const fill = async (withClaude: boolean) => {
    if (!nt) return;
    setStep("filling");
    setError(null);
    try {
      const groups = groupsOf(await rowsOf(cardIds));
      const all = [...groups.entries()];
      const out: Entry[] = [];
      if (withClaude) {
        setProgress([0, all.length]);
        for (let i = 0; i < all.length; i += NOTE_FILL_BATCH) {
          const batch = all.slice(i, i + NOTE_FILL_BATCH);
          const r = await api.fillNoteType(nt.id, { card_ids: batch.flatMap(([, rs]) => rs.map((x) => x.id)) });
          for (const n of r.notes) out.push({ ...n, on: n.fields !== null && !n.problem, values: Object.fromEntries(nt.fields.map((f) => [f, n.fields?.[f] ?? ""])) });
          setProgress([Math.min(i + batch.length, all.length), all.length]);
        }
      } else {
        for (const [gid, rs] of all) {
          const r = rs[0];
          const already = r.type === "custom" && r.note_type_id === nt.id;
          out.push({ group_id: gid, card_ids: rs.map((x) => x.id), type: r.type, before: oneLine([r.question, r.answer].filter(Boolean).join(" · ")), fields: null, problem: already ? "Already of this note type." : null, on: false, values: Object.fromEntries(nt.fields.map((f) => [f, ""])) });
        }
      }
      setEntries(out);
      setStep("review");
    } catch (e) {
      setError(e);
      setStep("pick");
    }
  };

  const apply = async () => {
    if (!nt) return;
    setBusy(true);
    setError(null);
    try {
      const ticked = entries.filter((e) => e.on);
      const r = await api.convertToNoteType(nt.id, { notes: ticked.map((e) => ({ group_id: e.group_id, fields: e.values })) });
      void reloadNoteTypes();
      onDone(`${plural(r.converted, "note")} moved to ${nt.name}; schedules and history kept.`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const keepDesign = async () => {
    if (!proposal) return;
    setBusy(true);
    setError(null);
    try {
      const row = await api.createNoteType(toDraft(proposal.state));
      setMade(row);
      setTarget(row.id);
      setProposal(null);
      void reloadNoteTypes();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const ticked = entries.filter((e) => e.on).length;
  const usable = entries.filter((e) => e.problem !== "Already of this note type.");
  const title = `Change the note type of ${plural(cardIds.length, "card")}`;

  if (step === "filling")
    return (
      <Modal title={title} onClose={onClose} wide>
        <div className="stack" data-testid="nt-filling">
          <Spinner label={progress[1] ? `Claude is filling ${plural(progress[1], "note")}: ${progress[0]} done…` : "Reading the cards…"} />
          {progress[1] > 0 && <Meter value={progress[0]} max={progress[1]} />}
        </div>
      </Modal>
    );

  if (step === "review" && nt)
    return (
      <Modal title={`Into ${nt.name}`} onClose={onClose} wide>
        <div className="stack" data-testid="nt-review">
          <div className="row">
            <span className="muted small">
              {plural(ticked, "note")} of {usable.length} ticked
            </span>
            <button type="button" className="btn btn-small btn-ghost" onClick={() => setEntries(entries.map((e) => ({ ...e, on: e.problem !== "Already of this note type." && nt.fields.some((f) => !blank(e.values[f] ?? "")) })))}>
              Tick all filled
            </button>
          </div>
          <ul className="nt-fill-list">
            {entries.map((e, i) => {
              const put = (patch: Partial<Entry>) => setEntries(entries.map((x, j) => (j === i ? { ...x, ...patch } : x)));
              const already = e.problem === "Already of this note type.";
              return (
                <li key={e.group_id} className={`ditem nt-fill${e.on ? "" : " is-unticked"}${e.problem ? " is-flagged" : ""}`} data-group={e.group_id} data-testid="nt-fill-row">
                  <div className="ditem-head">
                    <label className="check-row ditem-tick">
                      <input type="checkbox" checked={e.on} disabled={already} onChange={(x) => put({ on: x.target.checked })} data-testid="nt-fill-tick" />
                      <span className="dtype">{typeLabel(e)}</span>
                    </label>
                    {e.card_ids.length > 1 && <span className="muted small">{plural(e.card_ids.length, "card")}</span>}
                  </div>
                  <p className="nt-fill-before" data-testid="nt-fill-before">
                    {e.before || <span className="muted">(no text)</span>}
                  </p>
                  {e.problem && (
                    <p className="ditem-reason" data-testid="nt-fill-problem">
                      {e.problem}
                    </p>
                  )}
                  {!already && (
                    <div className="nt-fill-fields">
                      {nt.fields.map((f, k) => (
                        <FillField key={f} name={f} value={e.values[f] ?? ""} onChange={(v) => put({ values: { ...e.values, [f]: v } })} testid={`nt-fill-field-${k}`} />
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="muted small">Each card keeps its schedule and history.</p>
          {error !== null && <ErrorNote error={error} />}
          <div className="actions">
            <button type="button" className="btn btn-primary" disabled={busy || !ticked} onClick={() => void apply()} data-testid="nt-apply">
              {ticked ? `Move ${plural(ticked, "note")}` : "Move"}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setStep("pick")}>
              Back
            </button>
          </div>
        </div>
      </Modal>
    );

  return (
    <Modal title={title} onClose={onClose} wide>
      <div className="stack" data-testid="nt-change">
        {tooMany && <p className="field-error">Change at most {MAX_CARDS} cards at a time: select fewer.</p>}
        <fieldset className="qfieldset">
          <legend className="field-label">Into</legend>
          <div className="nt-choices" role="radiogroup">
            {[...noteTypes, ...(made && !noteTypes.some((n) => n.id === made.id) ? [made] : [])].map((n) => (
              <label key={n.id} className="check-row nt-choice">
                <input type="radio" name="nt-target" checked={target === n.id} onChange={() => setTarget(n.id)} data-testid={`nt-target-${n.id}`} />
                <span>
                  <b>{n.name}</b> <span className="muted small">{n.fields.join(" · ")}</span>
                </span>
              </label>
            ))}
            <label className="check-row nt-choice">
              <input type="radio" name="nt-target" checked={target === "design"} onChange={() => setTarget("design")} data-testid="nt-target-design" />
              <span>Design one with Claude</span>
            </label>
          </div>
        </fieldset>
        {target === "design" && (
          <div className="stack">
            <AskClaude
              label="Describe it"
              placeholder="e.g. the term on the front; its meaning and an example on the back"
              ask={async (request) => {
                const r = await api.designNoteType({ request, card_ids: cardIds.slice(0, MAX_CARDS) });
                return { summary: r.summary, state: fromDesign(r.note_type, null) };
              }}
              onReply={setProposal}
            />
            {proposal && <DesignPreview proposal={proposal} busy={busy} onKeep={() => void keepDesign()} onDiscard={() => setProposal(null)} />}
          </div>
        )}
        {error !== null && <ErrorNote error={error} />}
        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={!nt || tooMany} onClick={() => void fill(true)} data-testid="nt-fill-claude">
            Fill with Claude
          </button>
          <button type="button" className="btn" disabled={!nt || tooMany} onClick={() => void fill(false)} data-testid="nt-fill-hand">
            Fill by hand
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** One field of a note under review: a box as tall as its text. */
function FillField({ name, value, onChange, testid }: { name: string; value: string; onChange: (v: string) => void; testid: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, value);
  return (
    <label className="field">
      <span>{name}</span>
      <textarea ref={ref} className="input" rows={1} value={value} onChange={(x) => onChange(x.target.value)} data-testid={testid} />
    </label>
  );
}

function DesignPreview({ proposal, busy, onKeep, onDiscard }: { proposal: Proposal; busy: boolean; onKeep: () => void; onDiscard: () => void }) {
  const [sel, setSel] = useState(0);
  const values = useMemo(() => sampleValues(proposal.state, null), [proposal]);
  return (
    <div className="nt-design-preview">
      <NotePreview state={proposal.state} values={values} sel={sel} onSel={setSel} head={<ProposalBar proposal={proposal} view={null} onKeep={onKeep} onDiscard={onDiscard} keepLabel={`Save as ${proposal.state.name}`} busy={busy} />} />
    </div>
  );
}
