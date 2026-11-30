// The Settings screen is three pages under one heading: general settings, your profile, and the
// question check. Each keeps its own address (/system, /profile, /audit).
import { ReactNode, useState } from "react";
import { NavLink } from "react-router-dom";
import { getTheme, setTheme, Theme } from "../lib/theme";

const TABS = [
  { to: "/system", label: "General" },
  { to: "/profile", label: "Profile" },
  { to: "/audit", label: "Question check" },
];

export function SettingsHead({ children }: { children?: ReactNode }) {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
        </div>
        {children}
      </div>
      <nav className="page-tabs" aria-label="Settings" data-testid="settings-tabs">
        {TABS.map((t) => (
          <NavLink key={t.to} to={t.to} end>
            {t.label}
          </NavLink>
        ))}
      </nav>
    </>
  );
}

const THEMES: { value: Theme; name: string }[] = [
  { value: "system", name: "Auto" },
  { value: "light", name: "Light" },
  { value: "dark", name: "Dark" },
];

/** Light, dark, or the device's own setting. Kept on this device. */
export function ThemePick() {
  const [theme, pick] = useState<Theme>(getTheme);
  return (
    <div className="card theme-pick" role="group" aria-label="Theme">
      <span>
        <span className="theme-pick-name">Theme</span>
        <span className="muted small" style={{ display: "block" }}>
          Auto follows this device. Kept on this device only.
        </span>
      </span>
      <span className="theme-pick-options">
        {THEMES.map((t) => (
          <button
            key={t.value}
            type="button"
            aria-pressed={theme === t.value}
            data-testid={`theme-${t.value}`}
            onClick={() => {
              setTheme(t.value);
              pick(t.value);
            }}
          >
            {t.name}
          </button>
        ))}
      </span>
    </div>
  );
}
