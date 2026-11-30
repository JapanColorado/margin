// Draws the app icons: the crucible mark of the top bar, light on the accent colour.
//
//   node scripts/make-icons.cjs        (from web/; needs Playwright with a Chromium it can launch,
//                                       the same as the e2e scripts; it is not a dependency)
//
// Writes into public/icons/:
//   icon-192.png, icon-512.png       rounded square, transparent corners   (manifest, purpose "any")
//   icon-maskable-512.png            full-bleed square, mark inside the safe zone  ("maskable")
//   apple-touch-icon.png             180 px, full-bleed (iOS rounds it itself)
//   badge-96.png                     the mark alone, white on transparent (Android status bar)
// The PNGs are committed; run this again only when the mark or the colours change.
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

const ACCENT = "#15171c"; // --text in src/styles.css (light scheme)
const PAPER = "#ff8a3c"; // --accent-fill
const OUT = path.join(__dirname, "..", "public", "icons");

// The mark on a 32-unit grid (the same path as the favicon in index.html), centred at (16, 16.5).
const MARK = "M6 8h20l-3 14a4 4 0 0 1-4 3h-6a4 4 0 0 1-4-3z";

/** `scale`: how much of the square the 32-unit grid fills (a maskable icon keeps the mark small). */
function svg(size, { radius, scale, background, mark }) {
  const g = (size * scale) / 32;
  const off = (size - 32 * g) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  ${background ? `<rect width="${size}" height="${size}" rx="${radius * size}" fill="${background}"/>` : ""}
  <path d="${MARK}" fill="${mark}" transform="translate(${off} ${off - 0.5 * g}) scale(${g})"/>
</svg>`;
}

const ICONS = [
  ["icon-192.png", 192, { radius: 0.22, scale: 0.78, background: ACCENT, mark: PAPER }],
  ["icon-512.png", 512, { radius: 0.22, scale: 0.78, background: ACCENT, mark: PAPER }],
  ["icon-maskable-512.png", 512, { radius: 0, scale: 0.58, background: ACCENT, mark: PAPER }],
  ["apple-touch-icon.png", 180, { radius: 0, scale: 0.72, background: ACCENT, mark: PAPER }],
  ["badge-96.png", 96, { radius: 0, scale: 0.95, background: null, mark: "#ffffff" }],
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  for (const [name, size, opts] of ICONS) {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    await page.setContent(`<body style="margin:0;background:transparent">${svg(size, opts)}</body>`);
    await page.locator("svg").screenshot({ path: path.join(OUT, name), omitBackground: true });
    await page.close();
    console.log(`${name}  ${size}x${size}`);
  }
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
