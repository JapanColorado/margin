// The prompt for the server's access token (see api/auth.ts). It covers the whole screen: with
// a token configured the server answers nothing else until this browser holds it.
import { FormEvent, useEffect, useRef, useState } from "react";
import { submitToken, useTokenGate } from "../api/auth";

export function TokenGate() {
  const gate = useTokenGate();
  const [token, setToken] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (gate.open) input.current?.focus();
  }, [gate.open, gate.error]);
  if (!gate.open) return null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (token.trim() && !gate.busy) void submitToken(token.trim()).then(() => setToken(""));
  };

  return (
    <div className="token-gate" role="dialog" aria-modal="true" aria-labelledby="token-gate-title" data-testid="token-gate">
      <form className="token-card" onSubmit={submit}>
        <h2 id="token-gate-title">Access token</h2>
        <p className="muted">
          This Crucible server answers only a browser that holds its access token (<span className="mono">server.token</span> in its configuration). Enter it once: the server then remembers this browser.
        </p>
        <input
          ref={input}
          className={`input${gate.error ? " is-bad" : ""}`}
          type="password"
          autoComplete="current-password"
          autoCapitalize="off"
          spellCheck={false}
          value={token}
          disabled={gate.busy}
          aria-label="Access token"
          aria-invalid={!!gate.error}
          onChange={(e) => setToken(e.target.value)}
        />
        {gate.error && (
          <div className="field-error" role="alert" data-testid="token-error">
            {gate.error}
          </div>
        )}
        <div className="actions">
          <button type="submit" className="btn btn-primary btn-large" disabled={gate.busy || !token.trim()}>
            {gate.busy ? "Checking…" : "Unlock"}
          </button>
        </div>
      </form>
    </div>
  );
}
