// Signed out of Cloudflare Access (see api/auth.ts): the login in front of the server has expired,
// so nothing reaches the server until it is renewed. Signing in is Cloudflare's own page, reached by
// loading this one again; in the Android app that page opens inside the app.
import { useSignInGate } from "../api/auth";

export function SignInGate() {
  const signedOut = useSignInGate();
  if (!signedOut) return null;
  return (
    <div className="token-gate" role="dialog" aria-modal="true" aria-labelledby="signin-gate-title" data-testid="signin-gate">
      <div className="token-card">
        <h2 id="signin-gate-title">Signed out</h2>
        <p className="muted">Your sign-in has expired, so the server is not answering. Sign in again to carry on; the last thing you sent may need doing again.</p>
        <div className="actions">
          <button type="button" className="btn btn-primary btn-large" autoFocus onClick={() => window.location.reload()}>
            Sign in again
          </button>
        </div>
      </div>
    </div>
  );
}
