// Settings, the Read aloud tab (/settings/read-aloud): the voice, the speed, Skip silence and the
// Colab GPU (config.toml's [read_aloud]), and Colab itself: whether it is signed in (with the
// steps to sign in, from a terminal on the server), free disk, what the renderer is doing, and
// Stop rendering.
import { useState } from "react";
import { api } from "../api";
import { ConfigCard, ConfigGate, FieldSpec, useConfig } from "../components/ConfigFields";
import { Badge, ErrorNote, Spinner } from "../components/controls";
import { SettingsPage } from "../components/SettingsHead";
import { VOICE_NAME } from "../reader/ReadAloud";
import { errText } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import "../styles/readaloud.css";

const GPUS: [string, string][] = [
  ["T4", "T4 (free, slowest)"],
  ["L4", "L4"],
  ["G4", "G4"],
  ["A100", "A100 (fastest, most compute units)"],
];

const FIELDS: FieldSpec[] = [
  { key: "read_aloud.voice", label: "Voice", options: Object.entries(VOICE_NAME), hint: "For audio rendered from now on." },
  { key: "read_aloud.speed", label: "Speed", unit: "×", hint: "1 is the voice's own pace. Applies at once." },
  { key: "read_aloud.skip_silence", label: "Skip silence", hint: "Cuts long pauses inside sentences short. Applies at once." },
  { key: "read_aloud.gpu", label: "Colab GPU", options: GPUS, hint: "All but the T4 use Colab compute units." },
];

export function SettingsReadAloudPage() {
  const config = useConfig();
  return (
    <SettingsPage>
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
      <div className="card-head">
        <h2>Google Colab</h2>
        {!c.cli ? <Badge tone="bad">colab command missing</Badge> : c.signed_in ? <Badge tone="ok">signed in</Badge> : <Badge tone="warn">needs sign-in</Badge>}
      </div>
      <dl className="kv kv-stack colab-facts">
        <dt>Free disk</dt>
        <dd data-testid="colab-disk">
          {c.free_gb.toFixed(1)} GB {lowDisk && <Badge tone="bad">below {c.min_free_gb} GB: rendering refused</Badge>}
        </dd>
        {c.message && (
          <>
            <dt>Last</dt>
            <dd data-testid="colab-message">{c.message}</dd>
          </>
        )}
      </dl>
      {!c.cli && <p className="small">Rebuild the server&apos;s image to bring it back.</p>}
      {c.cli && !c.signed_in && (
        <div className="colab-sign-in" data-testid="colab-sign-in">
          <p className="small">Sign in once, from a terminal on the server:</p>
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
          <span className="muted small">Drops the queue and releases the GPU; rendered audio stays.</span>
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
