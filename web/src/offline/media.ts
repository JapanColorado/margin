// The pictures kept with what is kept for offline use (a practice batch's card images and book
// figures, the figures of sections kept for reading), in the cache public/sw.js answers from
// when the network fails. Each keep records the URLs it fetched, so removing it removes those
// no other keep still needs.

/** Where the images of kept questions and sections are kept (public/sw.js answers from it offline). */
export const MEDIA_CACHE = "margin-media";

/** Keep these images. Best effort: a missing image shows as missing. */
export async function keepMedia(urls: string[]): Promise<void> {
  if (!urls.length || typeof caches === "undefined") return;
  const cache = await caches.open(MEDIA_CACHE);
  await Promise.all(
    urls.map(async (u) => {
      try {
        // A book's figure is asked for each time online (an ETag of its crop): keep a fresh copy.
        const r = await fetch(u, { credentials: "same-origin", cache: "no-cache" });
        if (r.ok) await cache.put(u, r);
      } catch {
        /* the image will be missing offline */
      }
    }),
  );
}

/** Drop these images, except those `still` names (another keep's). */
export async function dropMedia(urls: string[], still: Iterable<string> = []): Promise<void> {
  if (!urls.length || typeof caches === "undefined") return;
  const keep = new Set(still);
  const cache = await caches.open(MEDIA_CACHE);
  await Promise.all(urls.filter((u) => !keep.has(u)).map((u) => cache.delete(u).catch(() => false)));
}
