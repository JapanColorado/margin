import { lazy, Suspense } from "react";
import { Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { MOCK } from "./api";
import { Badge, Spinner } from "./components/controls";
import { AuditPage } from "./pages/Audit";
import { ChapterPage } from "./pages/Chapter";
import { DiagnosticPage } from "./pages/Diagnostic";
import { ExperimentPage } from "./pages/Experiment";
import { LibraryPage } from "./pages/Library";
import { StudyPage } from "./pages/Study";
import { SystemPage } from "./pages/System";
import { TestsPage, TestTakePage } from "./pages/Tests";

// The knowledge map pulls in cytoscape + dagre; load it only when the map is opened.
const GraphPage = lazy(() => import("./pages/GraphPage").then((m) => ({ default: m.GraphPage })));

export function App() {
  const loc = useLocation();
  const wide = /^\/books\/\d+\/graph/.test(loc.pathname);
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Crucible
        </Link>
        <nav className="nav">
          <NavLink to="/" end>
            Library
          </NavLink>
          <NavLink to="/tests">Sealed tests</NavLink>
          <NavLink to="/audit">Audit</NavLink>
          <NavLink to="/experiment">Experiment</NavLink>
          <NavLink to="/system">System</NavLink>
        </nav>
        {MOCK && <Badge tone="warn">mock data</Badge>}
      </header>
      <main className={wide ? "page page-wide" : "page"}>
        <Routes>
          <Route path="/" element={<LibraryPage />} />
          <Route path="/chapters/:id" element={<ChapterPage />} />
          <Route path="/chapters/:id/study" element={<StudyPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/tests" element={<TestsPage />} />
          <Route path="/tests/:id" element={<TestTakePage />} />
          <Route path="/experiment" element={<ExperimentPage />} />
          <Route
            path="/books/:id/graph"
            element={
              <Suspense fallback={<div style={{ padding: 22 }}><Spinner label="Loading the knowledge map…" /></div>}>
                <GraphPage />
              </Suspense>
            }
          />
          <Route path="/books/:id/diagnostic" element={<DiagnosticPage />} />
          <Route path="/system" element={<SystemPage />} />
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
