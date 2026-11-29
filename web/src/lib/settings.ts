import { useEffect, useState } from "react";
import { api, Settings } from "../api";

// Settings are read on almost every screen (the confidence tap labels its levels from
// `calibration_levels`), so they are fetched once and shared.

let cached: Settings | null = null;
let pending: Promise<Settings> | null = null;
const listeners = new Set<(s: Settings) => void>();

export function loadSettings(): Promise<Settings> {
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = api.settings().then(
      (s) => {
        setSettings(s);
        return s;
      },
      (e) => {
        pending = null; // an older server, or offline: try again next time it is asked for
        throw e;
      },
    );
  }
  return pending;
}

/** Call with the server's reply after saving, so every open screen sees the new values. */
export function setSettings(s: Settings): void {
  cached = s;
  for (const fn of listeners) fn(s);
}

/**
 * Forget what was loaded. An offline session answers `settings()` from its bundle (only the
 * confidence levels are real there); when it ends, the next screen asks the server again.
 */
export function forgetSettings(): void {
  cached = null;
  pending = null;
}

/** The settings, or null until they have loaded (or if they cannot be). */
export function useSettings(): Settings | null {
  const [value, setValue] = useState<Settings | null>(cached);
  useEffect(() => {
    listeners.add(setValue);
    if (cached) setValue(cached);
    else loadSettings().catch(() => undefined);
    return () => {
      listeners.delete(setValue);
    };
  }, []);
  return value;
}
