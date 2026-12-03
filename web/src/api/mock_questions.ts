// Mock of what the Questions page adds to the cards API (docs/api.md, "Questions"): select-all,
// error reports and undoing a rewrite. One card (already suspended) starts out reported, so the
// browser's "Reported" entry has something to show. Drafts are mock_drafts.ts; Anki migrations mock_anki.ts.
import { Api, CardReportReason } from "./types";
import { cardStore } from "./mock_cards";
import { delay, fail } from "./mock";

const REASONS: CardReportReason[] = ["wrong_answer", "unclear", "typo", "other"];
let nextReport = 1;

// The suspended Japanese card (so no count elsewhere changes): it was suspended before the report.
const seeded = cardStore.cards.find((c) => c.suspended && c.type === "self_check");
if (seeded) seeded.reports = [{ id: nextReport++, reason: "typo", note: "The reading should be in hiragana only.", suspended: false, created_at: new Date(Date.now() - 2 * 86_400_000).toISOString() }];

export const mockQuestions: Pick<Api, "cardIds" | "reportCard" | "resolveCardReports" | "undoRewrite"> = {
  cardIds: (query = {}) => delay({ ids: cardStore.search(query).map((c) => c.id) }),
  reportCard: (id, body) => {
    const c = cardStore.cardOr404(id);
    if (!REASONS.includes(body.reason)) fail(422, `reason is one of ${REASONS.join(", ")}`);
    const suspends = !c.suspended;
    c.reports = [...(c.reports ?? []), { id: nextReport++, reason: body.reason, note: (body.note ?? "").trim(), suspended: suspends, created_at: new Date().toISOString() }];
    c.suspended = true;
    return delay(cardStore.detail(c));
  },
  resolveCardReports: (id) => {
    const c = cardStore.cardOr404(id);
    if (c.reports?.some((r) => r.suspended)) c.suspended = false;
    c.reports = [];
    return delay(cardStore.detail(c));
  },
  undoRewrite: (id) => {
    const c = cardStore.cardOr404(id);
    const was = c.rewrite ?? fail(409, "This card has no rewrite to undo.");
    for (const other of was.added) {
      const i = cardStore.cards.findIndex((x) => x.id === other && !x.reviews.length);
      if (i >= 0) cardStore.cards.splice(i, 1);
    }
    Object.assign(c, { type: was.type, fields: structuredClone(was.fields), tags: [...was.tags], rewrite: null, variant: null, updated: Date.now() });
    return delay(cardStore.detail(c));
  },
};
