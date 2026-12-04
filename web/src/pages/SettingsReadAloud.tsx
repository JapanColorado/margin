// Settings, the Read aloud tab (/settings/read-aloud): the voice, the speed, Skip silence and the
// Colab GPU (config.toml's [read_aloud]), and Colab itself: whether it is signed in (with the
// steps to sign in, from a terminal on the server), free disk, what the renderer is doing, and
// Stop rendering.
import { useState } from "react";
import { api } from "../api";
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { ScreenIntro, Term } from "../components/help";
import { SettingsPage } from "../components/SettingsHead";
import { VOICE_NAME } from "../reader/ReadAloud";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import "../styles/readaloud.css";

const GPUS: [string, string][] = [
  ["T4", "T4 (free, slowest)"],
  ["L4", "L4"],
  ["G4", "G4"],
  ["A100", "A100 (fastest, uses the most compute units)"],
];

const FIELDS: FieldSpec[] = [
  { key: "read_aloud.voice", label: "Voice", options: Object.entries(VOICE_NAME), hint: "Kokoro's voice for audio rendered from now on. Sections already rendered keep the voice they were made with until they are rendered again." },
  {
    key: "read_aloud.speed",
    label: "Speed",
    unit: "×",
    hint: "1 is the voice's own pace. Changing it needs nothing rendered again: the audio is made at up to 1.3 and played faster, at the same pitch. The bar in the Reader changes it too.",
  },
  {
    key: "read_aloud.skip_silence",
    label: <Term k="skip_silence">Skip silence</Term>,
    hint: "Long pauses inside sentences are cut short. Both versions are made when a book is rendered, so this switches at once.",
  },
  { key: "read_aloud.gpu", label: "Colab GPU", options: GPUS, hint: "The GPU asked of Colab when a book is rendered. A T4 is free within Colab's limits; the others use compute units." },
];

export function SettingsReadAloudPage() {
  const config = useConfig();
  return (
    <SettingsPage>
      <ScreenIntro id="settings-read-aloud" title="Reading aloud">
        <p>
          The Reader can <Term k="read_aloud">read aloud</Term>. The best voice is Kokoro's, made ahead of time on a Google Colab GPU and kept on your Margin server: start it
          from a book's page with <Term k="render">Render on Colab</Term>. Until then, this device's own voice reads.
        </p>
      </ScreenIntro>
      <ConfigGate state={config}>{(c) => <ConfigCard title="Voice and speed" config={c} specs={FIELDS} onSaved={config.setData} testid="config-read-aloud" />}</ConfigGate>
      <section className="section">
        <ColabCard />
      </section>
    </SettingsPage>
  );
}

function ColabCard() {
  const colab = useAsync(() => api.colabStatus(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useInterval(() => colab.reload(), 3000, !!colab.data?.running);
  if (!colab.data) return colab.error ? <ErrorNote error={colab.error} onRetry={colab.reload} /> : <Spinner />;
  const c = colab.data;
  const lowDisk = c.free_gb < c.min_free_gb;
  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      colab.setData(await api.stopRendering());
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card config-card" data-testid="colab-card" data-signed-in={c.signed_in ? "1" : "0"}>
      <h2>Google Colab</h2>
      <div className="colab-facts">
        <div>
          <span className="stat-label">Sign-in</span>{" "}
          {!c.cli ? <Badge tone="bad">colab command missing</Badge> : c.signed_in ? <Badge tone="ok">signed in</Badge> : <Badge tone="warn">needs sign-in</Badge>}
        </div>
        <div>
          <span className="stat-label">Free disk on the server</span>{" "}
          <span data-testid="colab-disk">
            {c.free_gb.toFixed(1)} GB {lowDisk && <Badge tone="bad">below {c.min_free_gb} GB: rendering is refused</Badge>}
          </span>
        </div>
        {c.message && (
          <div data-testid="colab-message">
            <span className="stat-label">Last</span> <span className="small">{c.message}</span>
          </div>
        )}
      </div>
      {!c.cli && <p className="small">The server's image has no colab command. It comes with Margin's environment; rebuilding the image brings it back.</p>}
      {c.cli && !c.signed_in && (
        <div className="colab-sign-in" data-testid="colab-sign-in">
          <p className="small">Margin renders through Colab with your Google account. Signing in is done once, from a terminal on the server, and is kept there (never in the app):</p>
          <ol className="small">
            {c.sign_in_steps.map((s, i) => (
              <li key={i}>
                <StepText text={s} />
              </li>
            ))}
          </ol>
          <button className="btn btn-small" onClick={() => colab.reload()} data-testid="colab-recheck">
            Check again
          </button>
        </div>
      )}
      {error && <div className="field-error">{error}</div>}
      {c.running && (
        <div className="actions">
          <button className="btn" disabled={busy} onClick={() => void stop()} data-testid="colab-stop">
            Stop rendering
          </button>
          <span className="muted small">Drops what is waiting and releases the GPU. Audio already here stays.</span>
        </div>
      )}
    </div>
  );
}

/** A step, with the command in it set as code ("…run: ssh rdwhite-vps"). */
function StepText({ text }: { text: string }) {
  const m = /^(.*run: )(.+)$/.exec(text);
  if (!m) return <>{text}</>;
  return (
    <>
      {m[1]}
      <code className="mono">{m[2]}</code>
    </>
  );
}
