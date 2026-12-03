// A visualisation a reply drew (a ```visualization fence: an HTML fragment), shown in a sandboxed
// frame with no network, after Study Reader's: scripts run, but the frame has an opaque origin
// (no allow-same-origin), cannot reach the app, its cookies or the network (the CSP allows only
// inline code and data: images), cannot open popups or submit forms. d3 and Chart.js are inlined
// when the code uses them, from the app's own copy (public/viz/). The app's colours reach it as
// CSS variables and `vizTheme`. The frame reports its height so it can fit its content.
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../components/controls";
import { onSchemeChange, shownScheme } from "../lib/theme";

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
const MAX_HEIGHT = 600;

const libs: Record<string, Promise<string>> = {};
function lib(name: "d3" | "chart"): Promise<string> {
  const file = name === "d3" ? "/viz/d3.min.js" : "/viz/chart.umd.min.js";
  libs[name] ??= fetch(file).then(
    (r) => (r.ok ? r.text() : ""),
    () => "",
  );
  return libs[name];
}

interface Theme {
  dark: boolean;
  colors: { fg: string; muted: string; border: string; surface: string; accent: string };
  series: string[];
}

function readTheme(): Theme {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string, f: string) => cs.getPropertyValue(n).trim() || f;
  return {
    dark: shownScheme() === "dark",
    colors: { fg: v("--text", "#222"), muted: v("--muted", "#666"), border: v("--border", "#ddd"), surface: v("--surface", "#fff"), accent: v("--accent", "#a84407") },
    series: [v("--scene-1", "#075a8e"), v("--scene-2", "#8d2661"), v("--scene-3", "#957f23"), v("--scene-4", "#8572bb"), v("--ok", "#2f7d4f"), v("--bad", "#b4532a")],
  };
}

/** The frame's whole document. */
function vizDoc(code: string, theme: Theme, scripts: string, key: string): string {
  const vars = [
    `--fg:${theme.colors.fg}`, `--muted:${theme.colors.muted}`, `--border:${theme.colors.border}`, `--surface:${theme.colors.surface}`, `--accent:${theme.colors.accent}`,
    ...theme.series.map((c, i) => `--series-${i + 1}:${c}`),
  ].join(";"); // prettier-ignore
  // `</script` inside the JSON would end the script element early.
  const json = JSON.stringify(theme).replace(/</g, "\\u003c");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{${vars};color-scheme:${theme.dark ? "dark" : "light"}}html,body{margin:0;background:transparent;color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}body{padding:4px;overflow-x:auto}svg,canvas{max-width:100%}</style>
<script>window.vizTheme=${json};window.alert=window.confirm=window.prompt=function(){};</script>
${scripts}
</head><body>${code}
<script>(function(){var last=0;function report(){var h=Math.ceil(document.documentElement.scrollHeight);if(h!==last){last=h;parent.postMessage({vizKey:${JSON.stringify(key)},height:h},"*");}}new ResizeObserver(report).observe(document.documentElement);window.addEventListener("load",report);setTimeout(report,50);})();</script>
</body></html>`;
}

function useVizDoc(code: string, key: string): string | null {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => onSchemeChange(() => setTheme(readTheme())), []);
  const needs = useMemo(() => ({ d3: /\bd3\s*\./.test(code), chart: /\bnew\s+Chart\b|\bChart\s*\./.test(code) }), [code]);
  const [doc, setDoc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([needs.d3 ? lib("d3") : Promise.resolve(""), needs.chart ? lib("chart") : Promise.resolve("")]).then(([d3, chart]) => {
      const scripts = [d3, chart]
        .filter(Boolean)
        .map((s) => `<script>${s.replace(/<\/script/gi, "<\\/script")}</script>`)
        .join("\n");
      if (live) setDoc(vizDoc(code, theme, scripts, key));
    });
    return () => {
      live = false;
    };
  }, [code, theme, needs, key]);
  return doc;
}

let serial = 0;

function Frame({ code, title, max }: { code: string; title: string; max: number }) {
  const key = useMemo(() => `viz-${++serial}`, []);
  const doc = useVizDoc(code, key);
  const [height, setHeight] = useState(180);
  const ref = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow || !e.data || e.data.vizKey !== key) return;
      const h = Number(e.data.height);
      if (Number.isFinite(h) && h > 0) setHeight(Math.min(max, Math.max(60, h)));
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [key, max]);
  if (doc === null) return <div className="viz-frame viz-loading" style={{ height }} />;
  return <iframe ref={ref} className="viz-frame" title={title} sandbox="allow-scripts" srcDoc={doc} style={{ height }} />;
}

/** A visualisation in a reply: the frame, with a button to open it larger. */
export function Viz({ code, title }: { code: string; title: string }) {
  const [big, setBig] = useState(false);
  return (
    <figure className="viz" data-testid="chat-viz">
      <figcaption className="viz-head">
        <span className="viz-title">{title || "Visualisation"}</span>
        <button type="button" className="btn btn-small btn-ghost" onClick={() => setBig(true)} data-testid="viz-larger">
          Open larger
        </button>
      </figcaption>
      <Frame code={code} title={title || "Visualisation"} max={MAX_HEIGHT} />
      {big && (
        <Modal title={title || "Visualisation"} onClose={() => setBig(false)} wide>
          <Frame code={code} title={title || "Visualisation"} max={Math.round(window.innerHeight * 0.75)} />
        </Modal>
      )}
    </figure>
  );
}

/** A reply in parts: Markdown, and the visualisations between (one still being written: null code). */
export function splitViz(text: string): ({ kind: "md"; text: string } | { kind: "viz"; title: string; code: string | null })[] {
  const out: ({ kind: "md"; text: string } | { kind: "viz"; title: string; code: string | null })[] = [];
  const re = /```visualization[ \t]*([^\n]*)\n([\s\S]*?)(?:\n```|$)/g;
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > at) out.push({ kind: "md", text: text.slice(at, m.index) });
    const closed = text.slice(m.index, re.lastIndex).trimEnd().endsWith("```") && re.lastIndex <= text.length && /\n```$/.test(text.slice(m.index, re.lastIndex));
    out.push({ kind: "viz", title: m[1].trim(), code: closed ? m[2] : null });
    at = re.lastIndex;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (at < text.length) out.push({ kind: "md", text: text.slice(at) });
  return out;
}
