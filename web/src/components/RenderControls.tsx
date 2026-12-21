// Render on Colab, in the Read aloud section of a book's page (pages/Book.tsx): the book's read-aloud
// audio made on a Colab GPU with the voice and speed in Settings → Read aloud, with its progress
// and Stop rendering (which releases the GPU). It cannot start until Colab is signed in (once, from
// a terminal on the server: Settings → Read aloud says how), nor with the server's disk nearly
// full; either is said here instead of the button.
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, ColabView, RenderStatus } from "../api";
import { errText, plural } from "../lib/format";
import { useAsync, useInterval } from "../lib/hooks";
import { useOfflineMode } from "../lib/mode";
import { ErrorNote, Meter } from "./controls";
import { Term } from "./help";
import "../styles/readaloud.css";

const ACTIVE = new Set(["narrating", "queued", "starting", "installing", "rendering"]);

/** Why rendering cannot start now (null: it can). */
export function cannotRender(c: ColabView | undefined): { state: "no_cli" | "needs_sign_in" | "low_disk"; text: string } | null {
  if (!c) return null;
  if (!c.cli) return { state: "no_cli", text: "The colab command is not installed on the server." };
  if (!c.signed_in) return { state: "needs_sign_in", text: "Colab is not signed in." };
  if (c.free_gb < c.min_free_gb) return { state: "low_disk", text: `Only ${c.free_gb.toFixed(1)} GB free on the server; rendering needs ${c.min_free_gb} GB.` };
  return null;
}

export function RenderControls({ bookId }: { bookId: number }) {
  const offline = useOfflineMode();
  const status = useAsync(() => api.renderStatus(bookId), [bookId]);
  const colab = useAsync(() => api.colabStatus(), [bookId]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const st: RenderStatus | undefined = status.data;
  const active = !!st && ACTIVE.has(st.state);
  useInterval(
    () => {
      status.reload();
      colab.reload();
    },
    1500,
    active && !offline,
  );
  const blocked = cannotRender(colab.data);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      status.setData(await api.renderBook(bookId));
    } catch (e) {
      setError(errText(e));
      colab.reload();
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      colab.setData(await api.stopRendering());
      status.reload();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!st) return status.error && !offline ? <ErrorNote error={status.error} onRetry={status.reload} /> : null;
  const all = st.units > 0 && st.units_with_audio >= st.units;
  const state = blocked && !active ? blocked.state : st.state;
  return (
    <div className="render-controls" data-testid="render-controls" data-state={state}>
      <div className="render-what">
        <p className="small" style={{ margin: 0 }} data-testid="render-status">
          {active ? (
            st.message ?? "Rendering…"
          ) : state === "failed" ? (
            <span className="render-failed">{st.message ?? "Rendering stopped with an error."}</span>
          ) : blocked ? (
            <>
              {blocked.text}{" "}
              {blocked.state === "needs_sign_in" && (
                <Link to="/settings/read-aloud" data-testid="render-sign-in">
                  How to sign in
                </Link>
              )}
            </>
          ) : all ? (
            `Kokoro audio for every section${st.state === "done" ? " · Colab GPU released" : ""}`
          ) : st.state === "stopped" ? (
            `${st.message ?? "Stopped."} Kokoro audio for ${st.units_with_audio} of ${plural(st.units, "section")}.`
          ) : st.units_with_audio > 0 ? (
            `Kokoro audio for ${st.units_with_audio} of ${plural(st.units, "section")}; the rest in this device's voice`
          ) : (
            <>
              In this device's voice until <Term k="render">rendered on Colab</Term>.
            </>
          )}
        </p>
        {active && st.total > 0 && (
          <div className="render-meter">
            <Meter value={st.rendered} max={st.total} />
            <span className="muted small">
              {st.rendered} of {plural(st.total, "section")}
            </span>
          </div>
        )}
        {error && <div className="field-error">{error}</div>}
      </div>
      <div className="render-actions">
        {active ? (
          <button className="btn btn-small" disabled={busy || offline} onClick={() => void stop()} data-testid="render-stop">
            Stop rendering
          </button>
        ) : (
          !all &&
          !blocked && (
            <button className="btn btn-small" disabled={busy || offline} onClick={() => void start()} data-testid="render-start">
              {state === "failed" || state === "stopped" ? "Render again" : "Render on Colab"}
            </button>
          )
        )}
      </div>
    </div>
  );
}
