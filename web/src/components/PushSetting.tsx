// Push notifications for the quick-question times and the bedtime five, on this device.
//
// Turning it on: (1) the browser must be able to (a secure context, a service worker, Web
// Push); (2) the learner allows notifications; (3) the device subscribes with the server's
// VAPID key and the subscription is sent to the server, and Settings.push is switched on.
// Turning it off removes this device's subscription and switches Settings.push off.
//
// Inside the Android app (lib/native.ts) there is no Web Push: the app asks the server itself
// what is due and shows the notifications, so this only reports the app's switch and opens it.
import { useCallback, useEffect, useState } from "react";
import { api, Settings } from "../api";
import { errText, plural } from "../lib/format";
import { inApp, onNative, sendNative } from "../lib/native";
import { setSettings } from "../lib/settings";
import { serviceWorkerWanted } from "../pwa/register";

/** Why push cannot work in this browser as it is now; null when it can. */
function unavailable(): string | null {
  if (!window.isSecureContext) return "Notifications need a secure connection. Open Crucible over HTTPS (or on localhost) on this device.";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return "This browser cannot receive notifications from a website. On an iPhone or iPad, add Crucible to the Home Screen first: notifications work only from the installed app there.";
  }
  if (!serviceWorkerWanted()) return "Notifications are delivered to the app's service worker, which only the normal build starts (not the development server, and not this preview).";
  return null;
}

/** A VAPID key arrives as base64url; subscribe() wants the bytes. */
function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function PushSetting({ settings }: { settings: Settings }) {
  return inApp() ? <AppNotifications /> : <WebPushSetting settings={settings} />;
}

/** Notifications shown by the Android app: on or off there, and a test that needs no server. */
function AppNotifications() {
  const [state, setState] = useState<{ enabled: boolean; permission: boolean } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    const off = onNative((m) => {
      if (m.type === "notifications.state") setState({ enabled: m.enabled === true, permission: m.permission === true });
    });
    sendNative({ type: "notifications.state" });
    // Coming back from the app's settings screen may have changed them.
    const again = () => {
      if (document.visibilityState === "visible") sendNative({ type: "notifications.state" });
    };
    document.addEventListener("visibilitychange", again);
    return () => {
      off();
      document.removeEventListener("visibilitychange", again);
    };
  }, []);
  const on = !!state?.enabled && state.permission;
  return (
    <div className="field push-setting" data-testid="push-setting" data-push={state === null ? "unknown" : on ? "on" : "off"}>
      <span>Notifications on this device</span>
      <div className="field-hint" data-testid="push-app">
        {state === null
          ? "…"
          : on
            ? "On. The Crucible app notifies this phone at the quick-question times and half an hour before bedtime."
            : state.enabled
              ? "Switched on in the app, but Android does not allow Crucible to show notifications. Allow them in the app's settings."
              : "Off. Switch them on in the app's settings."}
      </div>
      <div className="push-row">
        <button type="button" className="btn btn-small" onClick={() => sendNative({ type: "open-settings" })} data-testid="push-app-settings">
          App settings
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!on}
          onClick={() => {
            sendNative({ type: "notifications.test" });
            setNote("A test notification should appear now.");
          }}
          data-testid="push-test"
        >
          Send a test notification
        </button>
      </div>
      {note && (
        <div className="field-hint" data-testid="push-note">
          {note}
        </div>
      )}
      <div className="field-hint" data-testid="push-honest">
        A notification carries only its kind and a count, never a question or an answer. The app asks this server for them directly; nothing passes through a push service.
      </div>
    </div>
  );
}

function WebPushSetting({ settings }: { settings: Settings }) {
  const why = unavailable();
  const [subscribed, setSubscribed] = useState<boolean | null>(null); // this device; null while unknown
  const [devices, setDevices] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    api.pushKey().then(
      (k) => setDevices(k.n_devices),
      () => undefined,
    );
    if (why) {
      setSubscribed(false);
      return;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      setSubscribed(!!(reg && (await reg.pushManager.getSubscription())));
    } catch {
      setSubscribed(false);
    }
  }, [why]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const turnOn = async () => {
    if (Notification.permission === "denied") throw new Error("Notifications are blocked for this site. Allow them in the browser's site settings, then switch this on again.");
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") throw new Error("Notifications were not allowed, so nothing was switched on.");
    const reg = await navigator.serviceWorker.ready;
    const key = await api.pushKey();
    const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key.public_key) }));
    const r = await api.pushSubscribe(sub.toJSON());
    setDevices(r.n_devices);
    setSettings(await api.saveSettings({ push: true }));
    setSubscribed(true);
  };
  const turnOff = async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      const r = await api.pushUnsubscribe(sub.endpoint);
      setDevices(r.n_devices);
      await sub.unsubscribe();
    }
    setSettings(await api.saveSettings({ push: false }));
    setSubscribed(false);
  };
  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
      void refresh();
    } finally {
      setBusy(false);
    }
  };
  const test = () =>
    run(async () => {
      const r = await api.pushTest();
      setDevices(r.n_devices);
      setNote(r.n_devices === 0 ? "No device is subscribed, so nothing was sent." : `Sent to ${r.sent} of ${plural(r.n_devices, "device")}. It should appear within a few seconds.`);
    });

  const on = !!subscribed && settings.push;
  return (
    <div className="field push-setting" data-testid="push-setting" data-push={why ? "unavailable" : on ? "on" : "off"}>
      <span>Notifications on this device</span>
      <label className={`check-row${why ? " is-disabled" : ""}`}>
        <input type="checkbox" checked={on} disabled={!!why || busy || subscribed === null} onChange={(e) => void run(e.target.checked ? turnOn : turnOff)} aria-label="Push notifications on this device" data-testid="push-toggle" />
        <span>
          Notify this device
          <span className="muted small"> · at the quick-question times and half an hour before bedtime</span>
        </span>
      </label>
      {why ? (
        <div className="field-hint" data-testid="push-unavailable">
          Not available here. {why}
        </div>
      ) : (
        <>
          {settings.push && subscribed === false && <div className="field-hint">Notifications are on for another device, but not for this one. Tick the box to add it.</div>}
          <div className="push-row">
            <span className="muted small" data-testid="push-devices">
              {devices === null ? "…" : devices === 0 ? "No device is subscribed." : `${plural(devices, "device")} subscribed.`}
            </span>
            <button type="button" className="btn btn-small" disabled={busy || !devices} onClick={() => void test()} data-testid="push-test">
              Send a test notification
            </button>
          </div>
        </>
      )}
      {note && (
        <div className="field-hint" data-testid="push-note">
          {note}
        </div>
      )}
      {error && (
        <div className="field-error" role="alert" data-testid="push-error">
          {error}
        </div>
      )}
      <div className="field-hint" data-testid="push-honest">
        A notification carries only its kind and a count, never a question or an answer. It passes through the browser vendor's push service on its way here.
      </div>
    </div>
  );
}
