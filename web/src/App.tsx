import { getTheme, setTheme, Theme } from "./lib/theme";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, MOCK } from "./api";
import { CalculatorHost } from "./components/Calculator";
import { Badge, Spinner } from "./components/controls";
import "./styles/help.css";
import { TokenGate } from "./components/TokenGate";
import { loadSettings } from "./lib/settings";
import { AuditPage } from "./pages/Audit";
import { ChapterPage } from "./pages/Chapter";
import { DiagnosticPage } from "./pages/Diagnostic";
import { ExperimentPage } from "./pages/Experiment";
import { ExperimentProperPage } from "./pages/ExperimentProper";
import { HelpPage } from "./pages/Help";
import { LibraryPage } from "./pages/Library";
import { OfflineSessionPage } from "./pages/OfflineSession";
import { PlanPage } from "./pages/Plan";
import { ProfilePage } from "./pages/Profile";
import { ProgressPage } from "./pages/Progress";
import { QueuePage } from "./pages/Queue";
import { SessionPage } from "./pages/Session";
import { StudyPage } from "./pages/Study";
import { SystemPage } from "./pages/System";
import { TestsPage, TestTakePage } from "./pages/Tests";
import { BookRedirect, TodayPage } from "./pages/Today";
import { WelcomePage } from "./pages/Welcome";

// The knowledge map pulls in cytoscape + dagre; load it only when the map is opened.
const GraphPage = lazy(() => import("./pages/GraphPage").then((m) => ({ default: m.GraphPage })));

// Today and Progress live under a book (/books/:id/…); these patterns keep their nav entries
// lit on every screen that belongs to them.
const TODAY = /^\/(today$|sessions\/|books\/\d+\/(today|plan|micro|presleep|offline)$)/;
const PROGRESS = /^\/(progress$|books\/\d+\/progress$)/;
const EXPERIMENT = /^\/(experiment$|books\/\d+\/experiment$)/;

// Everything that is not part of the daily routine sits in the More menu, each with a line
// saying what it is for.
const MORE: { to: string; name: string; text: string; lit: RegExp }[] = [
  { to: "/tests", name: "Unseen tests", text: "Take a test on questions you have never practised, to measure what you really learned.", lit: /^\/tests/ },
  { to: "/profile", name: "Profile", text: "Your interests and background, used to pick examples you will care about.", lit: /^\/profile/ },
  { to: "/audit", name: "Question check", text: "Check a sample of Crucible's questions by hand, to see how often the material is wrong.", lit: /^\/audit/ },
  { to: "/experiment", name: "Experiment", text: "Test whether Crucible beats plain reading for you, chapter against chapter.", lit: EXPERIMENT },
  { to: "/system", name: "Settings", text: "Reminders, time zone, health checks, and how much model time has been used.", lit: /^\/system/ },
];

function MoreMenu({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const here = MORE.some((m) => m.lit.test(path));
  return (
    <div className="nav-more" ref={ref}>
      <button type="button" className={`nav-more-btn${here ? " active" : ""}`} aria-haspopup="true" aria-expanded={open} aria-controls="nav-menu" onClick={() => setOpen((o) => !o)}>
        More
      </button>
      {open && (
        <div className="nav-menu" id="nav-menu">
          {MORE.map((m) => (
            <Link key={m.to} to={m.to} className={m.lit.test(path) ? "active" : undefined} onClick={() => setOpen(false)}>
              <span className="nav-menu-name">{m.name}</span>
              <span className="nav-menu-text">{m.text}</span>
            </Link>
          ))}
          <ThemePick />
        </div>
      )}
    </div>
  );
}

const THEMES: { value: Theme; name: string }[] = [
  { value: "system", name: "Auto" },
  { value: "light", name: "Light" },
  { value: "dark", name: "Dark" },
];

/** Light, dark, or the device's own setting. Kept on this device. */
function ThemePick() {
  const [theme, pick] = useState<Theme>(getTheme);
  return (
    <div className="theme-pick" role="group" aria-label="Theme">
      <span className="theme-pick-name">Theme</span>
      <span className="theme-pick-options">
        {THEMES.map((t) => (
          <button
            key={t.value}
            type="button"
            aria-pressed={theme === t.value}
            title={t.value === "system" ? "Follow this device's setting" : undefined}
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

export function App() {
  const loc = useLocation();
  const wide = /^\/books\/\d+\/graph/.test(loc.pathname);
  const lit = (re: RegExp) => (re.test(loc.pathname) ? "active" : undefined);
  // Fetched up front so the confidence taps can say what they stand for the first time one is
  // shown. A server without settings is fine: the taps then carry their names only.
  useEffect(() => {
    loadSettings().catch(() => undefined);
  }, []);
  // A first visit goes to the setup guide, but only from the Library's own address: a deep link
  // is never taken away, and without a connection or an answer the Library simply stays.
  const navigate = useNavigate();
  useEffect(() => {
    if (window.location.pathname !== "/" || navigator.onLine === false) return;
    let live = true;
    api.onboarding().then(
      (o) => {
        if (live && o.show && window.location.pathname === "/") navigate("/welcome", { replace: true });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="shell">
      <TokenGate />
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">Crucible</span>
        </Link>
        <nav className="nav" aria-label="Main">
          <Link to="/today" className={lit(TODAY)}>
            Today
          </Link>
          <NavLink to="/" end>
            Library
          </NavLink>
          <Link to="/progress" className={lit(PROGRESS)}>
            Progress
          </Link>
        </nav>
        <MoreMenu path={loc.pathname} />
        <NavLink to="/help" className={({ isActive }) => `nav-help${isActive ? " active" : ""}`}>
          <span className="nav-help-long">How it works</span>
          <span className="nav-help-short" aria-hidden="true">
            Help
          </span>
        </NavLink>
        {MOCK && (
          <Badge tone="warn">
            mock<span className="badge-long"> data</span>
          </Badge>
        )}
      </header>
      <main className={wide ? "page page-wide" : "page"}>
        <Routes>
          <Route path="/" element={<LibraryPage />} />
          <Route path="/today" element={<BookRedirect to="today" />} />
          <Route path="/progress" element={<BookRedirect to="progress" />} />
          <Route path="/books/:id/today" element={<TodayPage />} />
          <Route path="/books/:id/plan" element={<PlanPage />} />
          <Route path="/books/:id/progress" element={<ProgressPage />} />
          <Route path="/books/:id/micro" element={<QueuePage kind="micro" />} />
          <Route path="/books/:id/presleep" element={<QueuePage kind="presleep" />} />
          <Route path="/sessions/:dailyId" element={<SessionPage />} />
          <Route path="/books/:id/offline" element={<OfflineSessionPage />} />
          <Route path="/chapters/:id" element={<ChapterPage />} />
          <Route path="/chapters/:id/study" element={<StudyPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/tests" element={<TestsPage />} />
          <Route path="/tests/:id" element={<TestTakePage />} />
          <Route path="/experiment" element={<ExperimentPage />} />
          <Route path="/books/:id/experiment" element={<ExperimentProperPage />} />
          <Route
            path="/books/:id/graph"
            element={
              <Suspense fallback={<div style={{ padding: 22 }}><Spinner label="Loading the concept map…" /></div>}>
                <GraphPage />
              </Suspense>
            }
          />
          <Route path="/books/:id/diagnostic" element={<DiagnosticPage />} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/system" element={<SystemPage />} />
          <Route path="/welcome" element={<WelcomePage />} />
          <Route path="/help" element={<HelpPage />} />
          <Route
            path="*"
            element={
              <div className="empty">
                Nothing here. <Link to="/">Back to the library</Link>
              </div>
            }
          />
        </Routes>
      </main>
      <CalculatorHost />
    </div>
  );
}
