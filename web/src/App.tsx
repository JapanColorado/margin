import { lazy, Suspense, useEffect } from "react";
import { Link, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, MOCK } from "./api";
import { Badge, Spinner } from "./components/controls";
import { TokenGate } from "./components/TokenGate";
import { loadSettings } from "./lib/settings";
import { AuditPage } from "./pages/Audit";
import { ChapterPage } from "./pages/Chapter";
import { DiagnosticPage } from "./pages/Diagnostic";
import { ExperimentPage } from "./pages/Experiment";
import { ExperimentProperPage } from "./pages/ExperimentProper";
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
          <NavLink to="/tests">Sealed tests</NavLink>
          <NavLink to="/audit">Audit</NavLink>
          <Link to="/experiment" className={lit(EXPERIMENT)}>
            Experiment
          </Link>
          <NavLink to="/profile">Profile</NavLink>
          <NavLink to="/system">System</NavLink>
        </nav>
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
              <Suspense fallback={<div style={{ padding: 22 }}><Spinner label="Loading the knowledge map…" /></div>}>
                <GraphPage />
              </Suspense>
            }
          />
          <Route path="/books/:id/diagnostic" element={<DiagnosticPage />} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/system" element={<SystemPage />} />
          <Route path="/welcome" element={<WelcomePage />} />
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
    </div>
  );
}
