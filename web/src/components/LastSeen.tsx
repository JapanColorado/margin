// Library, a book's page, a chapter's page and Today without the server: they show what was last
// seen online (offline/views.ts keeps it, api/index.ts gives it back), with one muted line saying
// when that was, inside <OfflineMode> so that the shared controls that change something turn
// themselves off. A section opens offline only if it is kept on this device for offline reading
// (offline/KeepReading.tsx); `useOpenable` says which links still lead somewhere.
import { useEffect, useRef, useState } from "react";
import { fmtDate } from "../lib/format";
import { unreachable, useOnline } from "../lib/online";
import { allKept } from "../offline/reading";
import { onChanged } from "../offline/store";
import { staleSince } from "../offline/views";
import "../styles/library.css";

interface Loaded {
  data: unknown;
  error: Error | null;
}

/**
 * Whether a page is offline: the device has no connection, what it shows is the copy kept as last
 * seen, or the server stopped answering after it was loaded. `since` is when the copy shown was
 * stored (null for the server's own answer). Back online, `reload` runs.
 */
export function useLastSeen(reload: () => void, ...states: Loaded[]): { offline: boolean; since: string | null } {
  const online = useOnline();
  const since = states.map((s) => staleSince(s.data)).find((x) => x !== null) ?? null;
  const offline = !online || since !== null || states.some((s) => s.data !== undefined && unreachable(s.error));
  const was = useRef(online);
  const again = useRef(reload);
  again.current = reload;
  useEffect(() => {
    if (online && !was.current) again.current();
    was.current = online;
  }, [online]);
  return { offline, since };
}

/** "Offline: as of Dec 3, 10:12", under a page's heading. */
export function OfflineLine({ since }: { since: string | null }) {
  return (
    <p className="muted small offline-line" data-testid="offline-as-of">
      {since ? `Offline: as of ${fmtDate(since)}` : "Offline"}
    </p>
  );
}

/** Whether a link can be followed: offline, a section (/read/:id) only if it is kept on this device. */
export function useOpenable(offline: boolean): (to: string | null | undefined) => boolean {
  const [kept, setKept] = useState<Set<number> | null>(null);
  useEffect(() => {
    if (!offline) return;
    const read = () =>
      allKept().then(
        (all) => setKept(new Set(all.flatMap((r) => r.units.map((u) => u.view.id)))),
        () => setKept(new Set()),
      );
    void read();
    return onChanged(() => void read());
  }, [offline]);
  return (to) => !!to && (!offline || !to.startsWith("/read/") || !!kept?.has(Number(to.slice("/read/".length))));
}
