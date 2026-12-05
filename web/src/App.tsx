import { onSchemeChange, setTheme, shownScheme } from "./lib/theme";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, MOCK } from "./api";
import { ChatDock } from "./chat/ChatPanel";
import { ContextMenuHost } from "./components/ContextMenu";
import "./styles/contextmenu.css";
import { CalculatorHost } from "./components/Calculator";
import { Badge, Spinner } from "./components/controls";
import "./styles/help.css";
import { SignInGate } from "./components/SignInGate";
import { TokenGate } from "./components/TokenGate";
import { loadSettings } from "./lib/settings";
import { BookPage } from "./pages/Book";
import { ChapterPage } from "./pages/Chapter";
import { DiagnosticPage } from "./pages/Diagnostic";
import { BookExperimentPage, ExperimentRecordPage } from "./pages/Experiment";
import { HelpPage } from "./pages/Help";
import { LibraryPage } from "./pages/Library";
import { OfflinePracticePage } from "./pages/OfflinePractice";
import { PlanPage } from "./pages/Plan";
import { ProgressPage } from "./pages/Progress";
import { PracticePage, PractiseRedirect } from "./pages/Practice";
import { SettingsGeneralPage } from "./pages/Settings";
import { SettingsBooksPage } from "./pages/SettingsBooks";
import { SettingsClaudePage } from "./pages/SettingsClaude";
import { SettingsStudyingPage } from "./pages/SettingsStudying";
import { SettingsPracticePage } from "./pages/SettingsPractice";
import { SettingsReadAloudPage } from "./pages/SettingsReadAloud";
import { SettingsSystemPage } from "./pages/SettingsSystem";
import { TestsPage, TestTakePage } from "./pages/Tests";
import { BookRedirect, ReaderRedirect, TodayPage } from "./pages/Today";
import { StatsPage } from "./pages/Stats";
import { ApprenticePage, MissionPage } from "./pages/ConceptActivity";
import { QuestionsPage } from "./pages/Questions";
import { AnkiImportPage } from "./questions/AnkiImport";
import { DraftPage } from "./questions/Drafts";
import { WelcomePage } from "./pages/Welcome";
import { ContentsPage } from "./reader/ContentsPage";
import { ReaderPage } from "./reader/ReaderPage";

// The knowledge map pulls in cytoscape + dagre; load it only when the map is opened.
const GraphPage = lazy(() => import("./pages/GraphPage").then((m) => ({ default: m.GraphPage })));

// These patterns keep the nav entries lit on every screen that belongs to them. A book's page, its
// map, chapters and placement quiz belong to the Library; its Progress, the experiments and unseen
// tests to Stats (they are reached from there and from the book).
const TODAY = /^\/(today$|books\/\d+\/plan$)/;
const LIBRARY = /^\/($|map$|books\/\d+($|\/(graph|diagnostic))|chapters\/\d+$|concepts\/)/;
const READER = /^\/(reader$|read\/|chapters\/\d+\/read$)/;
const PRACTICE = /^\/practice(\/offline)?$/;
const QUESTIONS = /^\/questions(\/|$)/;
const STATS = /^\/(stats$|progress$|experiments\/\d+$|tests(\/|$)|books\/\d+\/(progress|experiment)$)/;
const SETTINGS = /^\/settings(\/|$)/;

/** The margin mark: lines of text with a bracket in the margin (scripts/make-icons.cjs draws the same). */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 100 100" width="26" height="26" aria-hidden="true">
      <rect width="100" height="100" rx="22" className="brand-mark-bg" />
      <g className="brand-mark-lines">
        <rect x="42" y="25" width="36" height="7" rx="3.5" />
        <rect x="42" y="39" width="36" height="7" rx="3.5" />
        <rect x="42" y="53" width="36" height="7" rx="3.5" />
        <rect x="42" y="67" width="22" height="7" rx="3.5" />
      </g>
      <path d="M31 37.5H24.5V61.5H31" className="brand-mark-bracket" />
    </svg>
  );
}

/** One tap between light and dark. "Follow this device" is in Settings. */
function ThemeToggle() {
  const [scheme, setScheme] = useState(shownScheme);
  useEffect(() => onSchemeChange(() => setScheme(shownScheme())), []);
  const to = scheme === "dark" ? "light" : "dark";
  return (
    <button type="button" className="nav-icon" aria-label={`Switch to the ${to} theme`} title={`Switch to the ${to} theme`} data-testid="theme-toggle" onClick={() => setTheme(to)}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {scheme === "dark" ? (
          <>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
          </>
        ) : (
          <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z" />
        )}
      </svg>
    </button>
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
      <SignInGate />
      <header className="topbar">
        <Link to="/" className="brand">
          <BrandMark />
          <span className="brand-name">Margin</span>
        </Link>
        <nav className="nav" aria-label="Main">
          <Link to="/today" className={lit(TODAY)}>
            Today
          </Link>
          <Link to="/" className={lit(LIBRARY)}>
            Library
          </Link>
          <Link to="/reader" className={lit(READER)}>
            Reader
          </Link>
          <Link to="/practice" className={lit(PRACTICE)}>
            Practice
          </Link>
          <Link to="/questions" className={lit(QUESTIONS)}>
            Questions
          </Link>
          <Link to="/stats" className={lit(STATS)}>
            Stats
          </Link>
        </nav>
        <ThemeToggle />
        <Link to="/settings" className={`nav-icon${SETTINGS.test(loc.pathname) ? " active" : ""}`} aria-label="Settings" title="Settings" data-testid="nav-settings">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.8 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.800-1.200l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3.100 14H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.200-2.800l-.1-.1a2 2 0 1 1 2.800-2.800l.1.1a1.7 1.7 0 0 0 1.800.300H9a1.700 1.700 0 0 0 1-1.500V3a2 2 0 1 1 4 0v.1a1.700 1.700 0 0 0 2.800 1.200l.1-.1a2 2 0 1 1 2.800 2.800l-.1.1a1.700 1.700 0 0 0-.300 1.800V9a1.700 1.700 0 0 0 1.500 1H21a2 2 0 1 1 0 4h-.1a1.700 1.700 0 0 0-1.500 1z" />
          </svg>
        </Link>
        <span className="nav-sep" aria-hidden="true" />
        <NavLink to="/help" className={({ isActive }) => `nav-help${isActive ? " active" : ""}`}>
          About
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
          <Route path="/today" element={<TodayPage />} />
          <Route path="/practice" element={<PracticePage />} />
          <Route path="/practice/offline" element={<OfflinePracticePage />} />
          <Route path="/questions" element={<QuestionsPage />} />
          <Route path="/questions/drafts/:id" element={<DraftPage />} />
          <Route path="/questions/anki" element={<AnkiImportPage />} />
          <Route path="/reader" element={<ReaderRedirect />} />
          <Route path="/stats" element={<StatsPage />} />
          <Route path="/progress" element={<BookRedirect to="progress" />} />
          <Route path="/map" element={<BookRedirect to="graph" />} />
          <Route path="/books/:id" element={<BookPage />} />
          <Route path="/books/:id/today" element={<Navigate to="/today" replace />} />
          <Route path="/books/:id/plan" element={<PlanPage />} />
          <Route path="/books/:id/progress" element={<ProgressPage />} />
          <Route path="/chapters/:id" element={<ChapterPage />} />
          <Route path="/concepts/:nodeId/practise" element={<PractiseRedirect />} />
          <Route path="/concepts/:nodeId/apprentice" element={<ApprenticePage />} />
          <Route path="/concepts/:nodeId/mission" element={<MissionPage />} />
          <Route path="/chapters/:chapterId/read" element={<ContentsPage />} />
          <Route path="/read/:unitId" element={<ReaderPage />} />
          <Route path="/tests" element={<TestsPage />} />
          <Route path="/tests/:id" element={<TestTakePage />} />
          {/* The old address of the pilot report, gone: experiments are listed on Stats. */}
          <Route path="/experiment" element={<Navigate to="/stats" replace />} />
          <Route path="/books/:id/experiment" element={<BookExperimentPage />} />
          <Route path="/experiments/:id" element={<ExperimentRecordPage />} />
          <Route
            path="/books/:id/graph"
            element={
              <Suspense fallback={<div style={{ padding: 22 }}><Spinner label="Loading the concept map…" /></div>}>
                <GraphPage />
              </Suspense>
            }
          />
          <Route path="/books/:id/diagnostic" element={<DiagnosticPage />} />
          <Route path="/settings" element={<SettingsGeneralPage />} />
          <Route path="/settings/claude" element={<SettingsClaudePage />} />
          <Route path="/settings/studying" element={<SettingsStudyingPage />} />
          <Route path="/settings/practice" element={<SettingsPracticePage />} />
          <Route path="/settings/read-aloud" element={<SettingsReadAloudPage />} />
          <Route path="/settings/books" element={<SettingsBooksPage />} />
          <Route path="/settings/system" element={<SettingsSystemPage />} />
          {/* The old address of the General tab, kept for links and bookmarks. */}
          <Route path="/system" element={<Navigate to={{ pathname: "/settings", search: loc.search }} replace />} />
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
        {/* The chat panel (chat/): beside the Reader and Practice, which offer it. */}
        <ChatDock />
      </main>
      <CalculatorHost />
      <ContextMenuHost />
    </div>
  );
}
