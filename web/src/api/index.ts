import { httpApi } from "./client";
import type { Api } from "./types";

// `VITE_MOCK=1` swaps the HTTP client for in-memory fixtures (see mock_api.ts and the mock*.ts
// files it assembles). The mock modules are only loaded in that case, so they never ship in a
// normal build.
export const MOCK = import.meta.env.VITE_MOCK === "1";

let impl: Api = httpApi;

export async function initApi(): Promise<void> {
  if (MOCK) {
    const mod = await import("./mock_api");
    impl = mod.mockApi;
  }
}

// A stable object whose methods always forward to the active implementation.
export const api: Api = new Proxy({} as Api, {
  get(_t, prop: string) {
    return (impl as unknown as Record<string, unknown>)[prop];
  },
});

export * from "./types";
