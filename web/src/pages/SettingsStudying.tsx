// Settings, the Studying tab (/settings/studying): how reviews and sessions work, the placement
// quiz, how material is prepared, and the memory model. Values are written to config.toml.
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { ScreenIntro, Term } from "../components/help";
import { MemoryModelCard } from "../components/MemoryModelCard";
import { SettingsPage } from "../components/SettingsHead";

const REVIEWS: FieldSpec[] = [
  {
    key: "review.target_retention",
    label: "Review when recall chance falls to",
    as: "pct",
    hint: (
      <>
        A concept comes up for <Term k="review" /> when its <Term k="recall" /> falls to this. Higher means more reviews, each easier.
      </>
    ),
  },
  { key: "review.warm_recall", label: "Warm-up questions at the start of a session", unit: "questions" },
  { key: "review.stock", label: "Fresh questions kept ready for each concept", unit: "questions", hint: "So that a review is a question you have not seen before. More means more preparing." },
  { key: "session.minutes", label: "Session length for a new plan", unit: "minutes", hint: "A book's plan keeps its own length; this is where a new plan starts." },
  {
    key: "calibration.levels",
    label: "What the confidence taps stand for",
    as: "pct",
    parts: ["Unsure", "Fairly sure", "Certain"],
    hint: (
      <>
        The chance of being right each <Term k="confidence" /> tap claims. Your calibration is measured against these.
      </>
    ),
  },
  {
    key: "apprentice.clean_share",
    label: "Apprentice answers with no mistake in them",
    as: "pct",
    hint: (
      <>
        In <Term k="spot_mistake" />, this share of the apprentice's answers are right, so that “there is no mistake” is sometimes the answer.
      </>
    ),
  },
  { key: "apprentice.max_turns", label: "Replies the apprentice may give", unit: "replies" },
];

const PLACEMENT: FieldSpec[] = [
  { key: "diagnostic.time_budget_min", label: "Time for a placement quiz", unit: "minutes" },
  { key: "diagnostic.max_items", label: "Most questions in a placement quiz", unit: "questions" },
];

const MATERIAL: FieldSpec[] = [
  { key: "stage0.target_concepts", label: "Concepts to find in a chapter", unit: "concepts" },
  { key: "stage0.variants_per_concept", label: "Problems written for each concept", unit: "problems" },
  {
    key: "stage0.sealed_fraction",
    label: "Share of the book's problems kept for unseen tests",
    as: "pct",
    hint: (
      <>
        Kept out of practice so that an <Term k="unseen_test" /> measures what you can do with problems you have never met.
      </>
    ),
  },
  { key: "stage0.sealed_delays_days", label: "Unseen tests after a chapter, days later", unit: "days", hint: "One test for each number, for example 1, 7, 28. Each one needs its own share of problems." },
  {
    key: "limits.transcribe",
    label: "Pages read by the model",
    options: [
      ["auto", "Only pages with formulas, tables or little text"],
      ["all", "Every page"],
      ["none", "None: plain text extraction only"],
    ],
    hint: "The model turns a page into text with its formulas intact. The rest are read without it.",
  },
  {
    key: "verify.adjudicate",
    label: "When the writer and the checker disagree",
    options: [
      ["rich", "A third model decides, on the hardest simulation questions"],
      ["all", "A third model decides, on every question"],
      ["off", "The question is dropped"],
    ],
    hint: (
      <>
        Every answer is <Term k="checked" /> by a model that solves the problem blind.
      </>
    ),
  },
];

export function SettingsStudyingPage() {
  const config = useConfig();
  return (
    <SettingsPage>
      <ScreenIntro id="settings-studying" title="How studying works">
        <p>When reviews come, what a session opens with, what the confidence taps stand for, the placement quiz, and how a chapter's material is prepared.</p>
        <p>Changes apply from now on. Material already prepared stays as it is.</p>
      </ScreenIntro>
      <ConfigGate state={config}>
        {(c) => (
          <>
            <ConfigCard title="Reviews and sessions" config={c} specs={REVIEWS} onSaved={config.setData} testid="config-reviews" />
            <ConfigCard
              title={
                <>
                  <Term k="placement">Placement quiz</Term>
                </>
              }
              config={c}
              specs={PLACEMENT}
              onSaved={config.setData}
              testid="config-placement"
            />
            <ConfigCard
              title="Preparing material"
              intro="These apply to chapters prepared after the change. Chapters already prepared keep their material."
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
