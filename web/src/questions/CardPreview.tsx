// A card as practice shows it, both sides at once: for the editor's live preview, a draft's
// proposals and the card a rewrite would replace. `data` is what cards/model.py's card_data makes
// (cardData.ts on the page; lib/noteTemplate.ts's cardData for a note type's card, whose sides are
// drawn by NoteFace with the note type's style sheet, `css`).
import { CardShape } from "../api";
import { Markdown } from "../components/Markdown";
import { NoteFace } from "../components/NoteFace";
import { ImageLabels } from "../practice/CardAnswer";

const LETTERS = "ABCDEFGHIJ";

function answerOf(d: Record<string, unknown>): string {
  if (d.type === "choice") {
    const i = Number(d.answer);
    const choices = (d.choices as string[] | undefined) ?? [];
    return choices[i] !== undefined ? `${LETTERS[i]}. ${choices[i]}` : "(no right choice picked)";
  }
  if (d.type === "truefalse") return d.answer ? "True" : "False";
  if (d.type === "calculation") {
    const tol = d.tolerance !== undefined && d.tolerance !== null && d.tolerance !== "" ? ` (± ${d.tolerance})` : "";
    return `${String(d.answer ?? "")}${d.unit ? ` ${d.unit}` : ""}${tol}`;
  }
  return String(d.answer ?? "");
}

export function CardPreview({ data, compact, css, scopeKey }: { data: Record<string, unknown>; compact?: boolean; css?: string; scopeKey?: string }) {
  const type = String(data.type);
  if (type === "custom")
    return (
      <div className={`qpreview${compact ? " is-compact" : ""}`} data-testid="card-preview">
        <div className="qpreview-side">
          <div className="qpreview-label">Front</div>
          {data.question ? <NoteFace html={String(data.question)} css={css} scopeKey={scopeKey} side="front" /> : <p className="muted small">Nothing written yet.</p>}
        </div>
        <div className="qpreview-side">
          <div className="qpreview-label">Back</div>
          {data.answer ? <NoteFace html={String(data.answer)} css={css} scopeKey={scopeKey} side="back" /> : <p className="muted small">–</p>}
        </div>
      </div>
    );
  const rich = Boolean(data.html) || type === "self_check" || type === "fill_in";
  const shapes = (data.shapes as CardShape[] | undefined) ?? [];
  const active = Number(data.active ?? 0);
  return (
    <div className={`qpreview${compact ? " is-compact" : ""}`} data-testid="card-preview">
      <div className="qpreview-side">
        <div className="qpreview-label">Front</div>
        {data.question ? <Markdown rich={rich}>{String(data.question)}</Markdown> : type !== "image_labels" ? <p className="muted small">Nothing written yet.</p> : null}
        {type === "image_labels" && data.image ? <ImageLabels image={String(data.image)} shapes={shapes} active={active} showing={false} /> : null}
        {type === "choice" && (
          <ol className="qpreview-choices">
            {((data.choices as string[] | undefined) ?? []).map((c, i) => (
              <li key={i}>
                <span className="qpreview-letter">{LETTERS[i]}</span>
                <Markdown inline rich={rich}>
                  {c}
                </Markdown>
              </li>
            ))}
          </ol>
        )}
        {type === "truefalse" && <p className="muted small">Answered True or False.</p>}
        {type === "calculation" && <p className="muted small">Answered with a number{data.unit ? ` in ${String(data.unit)}` : ""}.</p>}
        {type === "short_answer" && <p className="muted small">Answered in a few sentences.</p>}
      </div>
      <div className="qpreview-side">
        <div className="qpreview-label">Back</div>
        {type === "image_labels" ? (
          <p>
            <b>{shapes.filter((s) => s.ord === active && s.text).map((s) => s.text).join(", ") || `Label ${active}`}</b>
          </p>
        ) : (
          <Markdown rich={rich}>{answerOf(data) || "–"}</Markdown>
        )}
        {type === "short_answer" && data.rubric ? (
          <div className="qpreview-extra">
            <div className="qpreview-label">A full answer covers</div>
            <Markdown rich={rich}>{String(data.rubric)}</Markdown>
          </div>
        ) : null}
        {data.explanation ? (
          <div className="qpreview-extra">
            <Markdown rich={rich}>{String(data.explanation)}</Markdown>
          </div>
        ) : null}
      </div>
    </div>
  );
}
