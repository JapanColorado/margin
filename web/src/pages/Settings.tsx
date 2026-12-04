// Settings, the General tab (/settings): what a learner changes first (theme, interests,
// notifications, the daily reminder, time zone) and the setup guide. A failing health check is shown
// at the top in plain words, with its fix; the checks themselves are on the System tab.
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, HealthCheck } from "../api";
import { ErrorNote } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsPage, ThemePick } from "../components/SettingsHead";
import { useAsync } from "../lib/hooks";

/** A failing check in plain words: what it means for you, and how to fix it. */
function plainProblem(c: HealthCheck): { what: string; fix: string } {
  const name = c.name.toLowerCase();
  if (/claude|login|sdk/.test(name))
    return { what: "Margin cannot reach Claude, so no new material can be prepared. Studying what is already prepared still works.", fix: "On the machine Margin runs on, run claude in a terminal and sign in, then reload this page." };
  if (name === "auth")
    return { what: "Margin is set to use an API key, but it has none, so no new material can be prepared.", fix: "On the Claude tab of Settings, paste a key or switch back to your Claude plan." };
  if (name === "chats")
    return {
      what: /no API key/.test(c.detail) ? "Chats have no API key, so Claude cannot answer in a chat. Everything else works." : `Chats: ${c.detail}`,
      fix: "On the Claude tab of Settings, paste a key from the Claude Console organization linked to your plan.",
    };
  if (name === "node")
    return { what: "Node is missing, so the drawings that come with some questions cannot be checked, and no new question with a drawing can be prepared.", fix: "Run pixi install in the Margin folder (it brings Node), then restart Margin." };
  if (/sandbox/.test(name))
    return { what: "Code written by the model is not fully isolated: it runs with resource limits only.", fix: "Install bubblewrap on the machine Margin runs on (for example sudo apt install bubblewrap), then restart Margin." };
  if (name === "pdf") return { what: "PDF books cannot be read.", fix: "Run pixi install in the Margin folder to restore PyMuPDF, then restart Margin." };
  if (/memory/.test(name)) return { what: "The memory model could not be loaded, so reviews may not be scheduled correctly.", fix: "Run pixi install in the Margin folder, then margin doctor for the details." };
  return { what: `The ${c.name} check fails: ${c.detail}`, fix: "Run margin doctor on the machine Margin runs on for the details." };
}

/** The failing checks, if any, as a note at the top of a tab. */
export function HealthProblems() {
  const health = useAsync(() => api.health(), []);
  if (health.error) return <ErrorNote error={health.error} onRetry={health.reload} />;
  const failing = (health.data?.checks ?? []).filter((c) => !c.ok);
  if (!failing.length) return null;
  return (
    <div className="note note-bad health-problems" role="alert" data-testid="health-problem">
      <div>
        {failing.map((c) => {
          const p = plainProblem(c);
          return (
            <div key={c.name} className="health-problem" data-check={c.name}>
              <div>
                <b>{p.what}</b>
              </div>
              <div>To fix it: {p.fix}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function SettingsGeneralPage() {
  const navigate = useNavigate();
  const [guideBusy, setGuideBusy] = useState(false);
  const [guideError, setGuideError] = useState<unknown>(null);
  const runGuide = async () => {
    setGuideBusy(true);
    setGuideError(null);
    try {
      await api.setOnboarding({ restart: true });
      navigate("/welcome");
    } catch (e) {
      setGuideError(e);
      setGuideBusy(false);
    }
  };

  return (
    <SettingsPage>
      <ScreenIntro id="settings" title="Your settings">
        <p>
          Here: the theme, your <Term k="interests" /> (where missions are set), whether this device gets notifications, a daily reminder to practise, and your time zone.
        </p>
        <p>The other tabs hold how Margin uses Claude and what it may spend, how studying works, resetting a book, and the system itself.</p>
      </ScreenIntro>

      <HealthProblems />

      <section className="section" id="settings">
        <ThemePick />
        <SettingsCard />
      </section>

      <section className="section" data-testid="guide-again">
        <div className="card">
          <div className="row row-between guide-row">
            <div>
              <h2 style={{ margin: 0 }}>Setup guide</h2>
              <p className="muted small" style={{ margin: "2px 0 0" }}>
                The first-visit steps: checks, a book, a little about you, and a plan.
              </p>
            </div>
            <div className="row guide-actions">
              <Link className="btn btn-ghost" to="/help">
                How Margin works
              </Link>
              <button className="btn" disabled={guideBusy} onClick={() => void runGuide()}>
                Run the setup guide again
              </button>
            </div>
          </div>
          {guideError !== null && <ErrorNote error={guideError} />}
        </div>
      </section>
    </SettingsPage>
  );
}
