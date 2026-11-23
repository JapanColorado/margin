// Whether the device has a network connection, as far as the browser knows. It can be wrong
// in one direction (connected, but the server is unreachable), so screens that need the
// server also treat a request that got no answer at all (ApiError status 0) as "offline".
import { useEffect, useState } from "react";
import { ApiError } from "../api/types";

export function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}

/** The request never got an answer: the device is offline or the server is not running. */
export const unreachable = (e: unknown): boolean => e instanceof ApiError && e.status === 0;
