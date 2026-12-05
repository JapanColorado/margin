// Settings, the General tab (/settings): what a learner changes first (theme, interests,
// notifications, the daily reminder, time zone) and the setup guide. A failing health check is shown
// at the top in plain words, with its fix; the checks themselves are on the System tab.
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, HealthCheck } from "../api";
import { ErrorNote } from "../components/controls";
import { SettingsCard } from "../components/SettingsCard";
import { SettingsPage, ThemePick } from "../components/SettingsHead";
import { useAsync } from "../lib/hooks";

/** A failing check in plain words: what it means for you, and how to fix it. */
function plainProblem(c: HealthCheck): { what: string; fix: string } {
  const name = c.name.toLowerCase();
  if (/claude|login|sdk/.test(name))
    return { what: "Margin cannot reach Claude: nothing new can be prepared. What is prepared still works.", fix: "run claude in a terminal on the server and sign in, then reload." };
  if (name === "auth")
    return { what: "Set to use an API key, but there is none: nothing new can be prepared.", fix: "paste a key on the Claude tab, or switch back to your Claude plan." };
  if (name === "chats")
    return {
      what: /no API key/.test(c.detail) ? "Chats have no API key, so they cannot be answered." : `Chats: ${c.detail}`,
      fix: "paste a key on the Claude tab.",
    };
  if (name === "node")
    return { what: "Node is missing: questions with drawings cannot be checked or prepared.", fix: "run pixi install in the Margin folder, then restart Margin." };
  if (/sandbox/.test(name))
    return { what: "Model-written code is not fully isolated: it runs with resource limits only.", fix: "install bubblewrap on the server (sudo apt install bubblewrap), then restart Margin." };
  if (name === "pdf") return { what: "PDF books cannot be read.", fix: "run pixi install in the Margin folder, then restart Margin." };
  if (/memory/.test(name)) return { what: "The memory model could not be loaded: reviews may be scheduled wrongly.", fix: "run pixi install in the Margin folder; margin doctor gives details." };
  return { what: `The ${c.name} check fails: ${c.detail}`, fix: "run margin doctor on the server for details." };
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
              <div>Fix: {p.fix}</div>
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
      <HealthProblems />

      <section className="section" id="settings">
        <ThemePick />
        <SettingsCard />
      </section>

      <section className="section" data-testid="guide-again">
        <div className="card">
          <div className="row row-between guide-row">
            <span className="settings-row-name">Setup guide</span>
            <button className="btn" disabled={guideBusy} onClick={() => void runGuide()}>
              Run again
            </button>
          </div>
          {guideError !== null && <ErrorNote error={guideError} />}
        </div>
      </section>
    </SettingsPage>
  );
}
