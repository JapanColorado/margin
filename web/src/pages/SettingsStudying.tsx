// Settings, the Studying tab (/settings/studying): how reviews and practice work, the placement
// quiz, how material is prepared, and the memory model. Values are written to config.toml.
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { MemoryModelCard } from "../components/MemoryModelCard";
import { SettingsPage } from "../components/SettingsHead";

const REVIEWS: FieldSpec[] = [
  { key: "review.target_retention", label: "Review when recall chance falls to", as: "pct", hint: "Higher: more reviews, each easier." },
  { key: "review.stock", label: "Fresh questions kept ready for each concept", unit: "questions", hint: "So each review is a new question. More means more preparing." },
  { key: "session.minutes", label: "Study time a day for a new plan", unit: "minutes", hint: "Each book's plan keeps its own." },
  { key: "calibration.levels", label: "What the confidence taps stand for", as: "pct", parts: ["Unsure", "Fairly sure", "Certain"], hint: "The chance of being right each tap claims." },
  { key: "apprentice.clean_share", label: "Apprentice answers with no mistake in them", as: "pct", hint: "So that “no mistake” is sometimes the right answer." },
  { key: "apprentice.max_turns", label: "Replies the apprentice may give", unit: "replies" },
];

const PLACEMENT: FieldSpec[] = [
  { key: "diagnostic.time_budget_min", label: "Time for a placement quiz", unit: "minutes" },
  { key: "diagnostic.max_items", label: "Most questions in a placement quiz", unit: "questions" },
];

const MATERIAL: FieldSpec[] = [
  { key: "stage0.target_concepts", label: "Concepts to find in a chapter", unit: "concepts" },
  { key: "stage0.variants_per_concept", label: "Problems written for each concept", unit: "problems" },
  { key: "stage0.sealed_fraction", label: "Share of problems kept for unseen tests", as: "pct" },
  { key: "stage0.sealed_delays_days", label: "Unseen tests after a chapter", unit: "days", hint: "One test per number, such as 1, 7, 28." },
  {
    key: "limits.transcribe",
    label: "Pages read by the model",
    options: [
      ["auto", "Only pages with formulas, tables or little text"],
      ["all", "Every page"],
      ["none", "None: plain text extraction only"],
    ],
  },
];

export function SettingsStudyingPage() {
  const config = useConfig();
  return (
    <SettingsPage>
      <ConfigGate state={config}>
        {(c) => (
          <>
            <ConfigCard title="Reviews and practice" config={c} specs={REVIEWS} onSaved={config.setData} testid="config-reviews" />
            <ConfigCard
              title="Placement quiz"
              config={c}
              specs={PLACEMENT}
              onSaved={config.setData}
              testid="config-placement"
            />
            <ConfigCard
              title="Preparing material"
              intro="For chapters prepared from now on."
              config={c}
              specs={MATERIAL}
              onSaved={config.setData}
              testid="config-material"
            />
          </>
        )}
      </ConfigGate>
      <section className="section">
        <MemoryModelCard />
      </section>
    </SettingsPage>
  );
}
