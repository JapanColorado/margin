// Shared plumbing for the smoke tests from Stage 2 on (practice.cjs, stage23.cjs, experiment.cjs,
// pwa.cjs, offline.cjs, welcome.cjs, and the rest): one browser page
// in the chosen viewport and colour scheme, console/page errors collected, screenshots named
// after the viewport and scheme, and layout checks made at every screenshot.
//
//   VIEW=phone|desktop   390x844 (touch) or 1280x900        default desktop
//   SCHEME=light|dark                                        default light
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");

const BASE = process.env.BASE || "http://127.0.0.1:4173";
const VIEW = process.env.VIEW === "phone" ? "phone" : "desktop";
const SCHEME = process.env.SCHEME === "dark" ? "dark" : "light";
const OUT = path.join(__dirname, "shots");
const SCRIPT = path.basename((require.main && require.main.filename) || "e2e", ".cjs");
fs.mkdirSync(OUT, { recursive: true });

// opts.init     functions or strings added with addInitScript (they run before the app, on
//               every load): a fake SpeechRecognition, a mocked PushManager, a message tap
// opts.context  extra browser-context options (permissions, serviceWorkers, ...)
// opts.launch   options for chromium.launch. pwa.cjs asks for the full Chromium build
//               ({channel: "chromium"}): the headless shell that is the default refuses
//               notification permission whatever is granted. If that build cannot be
//               launched, the default one is used and the script skips what it cannot do.
async function open(opts = {}) {
  let browser;
  try {
    browser = await chromium.launch(opts.launch || {});
  } catch (e) {
    if (!opts.launch) throw e;
    console.log(`note: could not launch ${JSON.stringify(opts.launch)} (${e.message.split("\n")[0]}); using the default browser`);
    browser = await chromium.launch();
  }
  const phone = VIEW === "phone";
  const ctx = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    deviceScaleFactor: phone ? 2 : 1,
    hasTouch: phone,
    isMobile: phone,
    colorScheme: SCHEME,
    ...(opts.context || {}),
  });
  for (const script of opts.init || []) await ctx.addInitScript(script);
  const page = await ctx.newPage();
  const errors = [];
  const fails = [];
  page.on("console", (m) => m.type() === "error" && errors.push("console: " + m.text()));
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

  const suffix = `-${VIEW}${SCHEME === "dark" ? "-dark" : ""}`;
  const check = (name, ok, detail = "") => {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
    if (!ok) fails.push(name);
    return ok;
  };
  const text = async (sel) => ((await page.textContent(sel)) || "").replace(/\s+/g, " ").trim();
  const count = (sel) => page.locator(sel).count();

  // What must hold on every screen: nothing wider than the viewport; on a phone, nothing meant
  // to be tapped is under 40px tall; the copy stays plain (no exclamation marks); and every
  // formula is drawn, by the KaTeX whose stylesheet the page loads (a second copy, such as one
  // rehype-katex brought with it, writes class names that stylesheet does not style).
  async function audit(name) {
    const r = await page.evaluate((isPhone) => {
      const out = { overflow: document.documentElement.scrollWidth - window.innerWidth, small: [], shout: [], tex: [] };
      for (const el of document.querySelectorAll(".katex-error")) out.tex.push(`not drawn: ${(el.getAttribute("title") || el.textContent || "").slice(0, 80)}`);
      for (const el of document.querySelectorAll(".katex-html")) if (el.children.length && !el.querySelector(".katex-base")) out.tex.push(`another KaTeX: ${(el.textContent || "").slice(0, 40)}`);
      const visible = (el) => {
        const b = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return b.width > 0 && b.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
      };
      if (isPhone) {
        const sel = "main button, main a.btn, main a.entry, main summary, main .check-row, main .check, .nav a, main input[type=range], main select, .topbar .nav-icon, .topbar .nav-help";
        for (const el of document.querySelectorAll(sel)) {
          if (!visible(el) || el.closest(".prose") || el.closest(".modal")) continue;
          const b = el.getBoundingClientRect();
          if (b.height < 39.5) out.small.push(`${el.tagName.toLowerCase()}.${String(el.className).split(" ").filter(Boolean).join(".")} "${(el.textContent || "").trim().slice(0, 24)}" ${Math.round(b.height)}px`);
        }
      }
      // Markdown from the fixtures (the apprentice's voice, textbook quotes) is not interface copy.
      const main = document.querySelector("main");
      if (main) {
        const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          const t = n.textContent || "";
          if (!t.includes("!")) continue;
          const el = n.parentElement;
          if (!el || el.closest(".prose, .katex, pre, code, .bubble, .excerpt, textarea, .job-log")) continue;
          out.shout.push(t.trim().slice(0, 60));
        }
      }
      return out;
    }, VIEW === "phone");
    if (r.overflow > 1) check(`${name}: no sideways overflow`, false, `${r.overflow}px wider than the viewport`);
    if (r.small.length) check(`${name}: tap targets at least 40px`, false, r.small.slice(0, 6).join(" | "));
    if (r.shout.length) check(`${name}: plain copy`, false, r.shout.slice(0, 3).join(" | "));
    if (r.tex.length) check(`${name}: formulas drawn`, false, r.tex.slice(0, 3).join(" | "));
  }

  const shot = async (name, full = true) => {
    await audit(name);
    await page.screenshot({ path: path.join(OUT, name + suffix + ".png"), fullPage: full });
  };

  const step = async (name, fn) => {
    try {
      await fn();
      console.log("ok   [" + name + "]");
    } catch (e) {
      fails.push(name);
      console.log("FAIL [" + name + "] - " + e.message.split("\n")[0]);
      // Named after the script too: scripts run side by side (run.cjs) and steps share names.
      await page.screenshot({ path: path.join(OUT, `fail-${SCRIPT}-` + name.replace(/\W+/g, "-") + suffix + ".png"), fullPage: true }).catch(() => {});
    }
  };

  const finish = async (label) => {
    await browser.close();
    if (errors.length) console.log("BROWSER ERRORS:\n" + errors.join("\n"));
    if (errors.length || fails.length) {
      console.log(`FAILED ${label} (${VIEW}, ${SCHEME}): ${fails.length} check(s), ${errors.length} browser error(s)`);
      process.exit(1);
    }
    console.log(`${label} ok (${VIEW}, ${SCHEME})`);
  };

  // Right-click menus (components/ContextMenu.tsx). `openMenu` opens the menu of `target` (a
  // selector, its first match, or a locator) as the viewport would: a long press on a phone, a
  // right-click on a desktop, and returns the menu. `menu` opens it and picks the item `label`
  // (a string matched exactly, or a RegExp). `menuLabels` reads the items and closes it again.
  let cdp = null;
  async function longPress(loc) {
    // In the middle of the screen: at its edge, the phone's bottom bar would take the press.
    await loc.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const b = await loc.boundingBox();
    if (!b) throw new Error("long press: the element is not on screen");
    const x = b.x + Math.min(b.width / 2, 40);
    const y = b.y + b.height / 2;
    cdp = cdp || (await ctx.newCDPSession(page));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await page.waitForTimeout(650);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  async function openMenu(target) {
    const loc = typeof target === "string" ? page.locator(target).first() : target;
    if (phone) await longPress(loc);
    else await loc.click({ button: "right", position: { x: 8, y: 8 } });
    const m = page.locator("[data-testid=context-menu]");
    await m.waitFor({ state: "visible", timeout: 4000 });
    // A long press's menu takes taps once the finger has lifted (a moment after).
    if (phone) await page.waitForTimeout(400);
    return m;
  }
  async function menu(target, label) {
    const m = await openMenu(target);
    await m.getByRole("menuitem", { name: label, exact: typeof label === "string" }).click();
    await m.waitFor({ state: "detached", timeout: 4000 });
  }
  async function menuLabels(target) {
    const m = await openMenu(target);
    const labels = (await m.getByRole("menuitem").allTextContents()).map((t) => t.trim());
    await page.keyboard.press("Escape");
    await m.waitFor({ state: "detached", timeout: 4000 });
    return labels;
  }

  return { page, ctx, browser, BASE, VIEW, SCHEME, check, text, count, shot, step, finish, errors, fails, openMenu, menu, menuLabels };
}

// The numeric answer box is a MathLive field (calc/AnswerField.tsx), not an <input>: set what it
// holds as typing would (plain answers such as 0.25, 1/4 or 25% read the same as LaTeX), and read
// it back. On a desktop the focus is left in it as typing leaves it, so Enter checks the answer. On
// a phone the script goes on as a thumb does after typing, by tapping the page: the focus on the
// page and MathLive's keyboard down, so that it does not cover what the script taps next;
// Enter, and 1, 2 or 3 for how sure, reach the page's own key handlers from there. `target` is a
// selector (its first match) or a locator.
async function fillAnswer(page, target, text) {
  const field = typeof target === "string" ? page.locator(target).first() : target;
  await field.evaluate(async (el, t) => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    el.value = t;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    if (el.disabled) return;
    // Settle by the clock (frames are slow on a busy machine), for longer than MathLive's timers
    // run, undoing whatever changes in the meantime.
    const touch = window.matchMedia("(pointer: coarse)").matches;
    const kb = window.mathVirtualKeyboard;
    const start = performance.now();
    let since = start;
    if (!touch) {
      // MathLive takes the focus 60 ms after focus(), and a popover that has just closed may hand
      // it back to its button: the field holds it for 100 ms.
      while (performance.now() - since < 100 && performance.now() - start < 8000) {
        if (document.activeElement !== el) {
          el.focus();
          since = performance.now();
        }
        await frame();
      }
      return;
    }
    // On a touch screen "focus in the field, keyboard down" never holds: MathLive brings its
    // keyboard up 300 ms after any focus change while a field has the focus, and putting it away
    // makes the field take the focus again, which brings it back up 300 ms later. Left in that
    // cycle, a blur from the page's own Enter does not stick (the next turn of it puts the focus
    // back) and the keys after it are typed into the field. The state that holds is the focus out
    // of the field with the keyboard down, for longer than MathLive's 300 ms timers; and as after
    // a tap on the page, the focus is on nothing else either (a popover's button that took it back
    // would take the Enter meant for the answer). Blurred as a tap blurs it: the element that holds
    // the focus, inside the field's shadow root (the field's own blur() leaves MathLive believing
    // it still has the focus, and its keyboard puts it back).
    while (performance.now() - since < 500 && performance.now() - start < 8000) {
      let active = document.activeElement;
      while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
      if (active && active !== document.body) {
        active.blur();
        since = performance.now();
      } else if (kb && kb.visible) {
        kb.hide();
        since = performance.now();
      }
      await frame();
    }
  }, text);
}

async function answerOf(page, target) {
  const field = typeof target === "string" ? page.locator(target).first() : target;
  return field.evaluate((el) => el.value);
}

module.exports = { open, fillAnswer, answerOf };
