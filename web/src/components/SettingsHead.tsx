// The Settings screen is seven tabs under one heading, each with its own address. They share one
// width (.settings-page), so moving between tabs never makes the page jump.
import { ReactNode, useState } from "react";
import { NavLink } from "react-router-dom";
import { getTheme, setTheme, Theme } from "../lib/theme";
import "../styles/settings.css";

export const SETTINGS_TABS = [
  { to: "/settings", label: "General" },
  { to: "/settings/claude", label: "Claude" },
  { to: "/settings/studying", label: "Studying" },
  { to: "/settings/practice", label: "Practice" },
  { to: "/settings/read-aloud", label: "Read aloud" },
  { to: "/settings/books", label: "Books" },
  { to: "/settings/system", label: "System" },
];

/** One Settings tab: the heading, the tab bar, then the tab's own content, at the shared width. */
export function SettingsPage({ actions, className, children }: { actions?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div className={`settings-page${className ? ` ${className}` : ""}`}>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
        </div>
        {actions}
      </div>
      <nav className="page-tabs" aria-label="Settings" data-testid="settings-tabs">
        {SETTINGS_TABS.map((t) => (
          <NavLink key={t.to} to={t.to} end>
            {t.label}
          </NavLink>
        ))}
      </nav>
      {children}
    </div>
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
