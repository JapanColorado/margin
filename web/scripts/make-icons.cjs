// Draws the app icons from the margin mark: four lines of text with an orange bracket in the margin
// beside two of them (a passage marked to ask about or study), on the text colour.
//
//   node scripts/make-icons.cjs        (from web/; needs Playwright with a Chromium it can launch,
//                                       the same as the e2e scripts; it is not a dependency)
//
// Writes into public/icons/:
//   favicon.svg                      the icon as SVG (index.html's favicon)
//   icon-192.png, icon-512.png       rounded square, transparent corners   (manifest, purpose "any")
//   icon-maskable-512.png            full-bleed square, mark inside the safe zone  ("maskable")
//   apple-touch-icon.png             180 px, full-bleed (iOS rounds it itself)
//   badge-96.png                     the mark alone, white on transparent (Android status bar)
// The PNGs are committed; run this again only when the mark or the colours change. The same mark is
// drawn in the top bar (BrandMark in src/App.tsx) and in the Android app's launcher and notification
// icons (android/app/src/main/res/drawable/ic_launcher_foreground.xml, ic_notification.xml): keep
// them in step.
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

const INK = "#15171c"; // --text in src/styles.css (light scheme)
const PAPER = "#f4f3ee"; // --bg
const ACCENT = "#ff8a3c"; // --accent-fill
const OUT = path.join(__dirname, "..", "public", "icons");

// The mark on a 100-unit grid. Its ink spans x 21.5–78, y 25–74, centred near (50, 50).
function mark(lines, bracket) {
  const line = (y, w) => `<rect x="42" y="${y}" width="${w}" height="7" rx="3.5" fill="${lines}"/>`;
  return [
    line(25, 36),
    line(39, 36),
    line(53, 36),
    line(67, 22),
    `<path d="M31 37.5H24.5V61.5H31" fill="none" stroke="${bracket}" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>`,
  ].join("");
}

/** `scale`: the mark's size against the square (a maskable icon keeps it inside the safe zone). */
function svg(size, { radius, scale, background, lines, bracket }) {
  const off = 50 - 50 * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100">${
    background ? `<rect width="100" height="100" rx="${radius * 100}" fill="${background}"/>` : ""
  }<g transform="translate(${off} ${off}) scale(${scale})">${mark(lines, bracket)}</g></svg>`;
}

const COLOURS = { background: INK, lines: PAPER, bracket: ACCENT };
const ICONS = [
  ["icon-192.png", 192, { radius: 0.22, scale: 1, ...COLOURS }],
  ["icon-512.png", 512, { radius: 0.22, scale: 1, ...COLOURS }],
  ["icon-maskable-512.png", 512, { radius: 0, scale: 0.82, ...COLOURS }],
  ["apple-touch-icon.png", 180, { radius: 0, scale: 0.92, ...COLOURS }],
  ["badge-96.png", 96, { radius: 0, scale: 1.55, background: null, lines: "#ffffff", bracket: "#ffffff" }],
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "favicon.svg"), svg(32, { radius: 0.22, scale: 1, ...COLOURS }) + "\n");
  console.log("favicon.svg");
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
