// Chats and notes against the MOCK build (see run.cjs): in the Reader, the highlights already there
// (a chat brought over from Study Reader, a note), a passage selected and asked about in a new chat
// (the reply streaming, a title given), a reply stopped partway, a message
// edited into one that draws a visualisation (in its sandboxed frame, opened larger), a reply
// regenerated, a rename, a highlight reopening its chat (the imported one, continued live), a
// passage added to the current chat, a note written on a selection and found from its highlight,
// the notes panel (reading order, the unplaced note apart, edit, export), a throwaway chat, a chat
// renamed and deleted from the list, and a figure asked about once the question before it is
// answered; in Practice, a chat opened beside a question, sent before and after it is answered;
// with no API key, and with this month's limit reached: the panel says so and points to Settings,
// and chats work once that is put right.
//
// Right-click menus (a long press on a phone): a chat's (on its title, and on its row in the list)
// and a chip's waiting in the composer. A message's and a note's text is there to be selected, so
// their menus open by right-click only: with a mouse their actions (Copy, Edit, Regenerate, Delete)
// are in the menu and not buttons; on a phone they stay buttons.
// Screenshots into e2e/shots/. Exits non-zero on a failed check, a layout problem (see lib.cjs)
// or any browser console error.
//
//   VIEW=phone|desktop  SCHEME=light|dark
const { open } = require("./lib.cjs");

// What the page sends with each message is kept in window.__chatSent (the mock API is wrapped as
// it is installed, as reader.cjs does).
const TAP = () => {
  window.__chatSent = [];
  Object.defineProperty(window, "__marginMock", {
    configurable: true,
    get: () => undefined,
    set(api) {
      const send = api.sendChat;
      api.sendChat = (id, body, on) => {
        window.__chatSent.push({ id, ...body });
        return send(id, body, on);
      };
      Object.defineProperty(window, "__marginMock", { value: api, writable: true, configurable: true });
    },
  });
};

(async () => {
  const t = await open({ init: [TAP] });
  const { page, BASE, VIEW, check, text, count, shot, step } = t;
  const phone = VIEW === "phone";
  const panel = '[data-testid="chat-panel"]';
  const msgs = `${panel} [data-testid="chat-msg"]`;
  const lastSent = () => page.evaluate(() => window.__chatSent[window.__chatSent.length - 1]);
  const highlights = (name) => page.evaluate((n) => (CSS.highlights.get(n) ? CSS.highlights.get(n).size : 0), name);
  const tap = async (sel) => {
    const el = page.locator(sel).first();
    if (phone) await el.tap();
    else await el.click();
  };
  // A reply: the panel's live message comes and goes, and a finished one takes its place.
  const replied = async (n) => {
    await page.waitForFunction((k) => document.querySelectorAll('[data-testid="chat-panel"] [data-testid="chat-msg"]').length >= k && !document.querySelector('[data-testid="chat-live"]'), n, { timeout: 20000 });
  };
  // Select `len` characters of a block's text from `from` (as dragging over it would).
  const select = async (block, from, len) => {
    await page.evaluate(
      ([i, a, n]) => {
        const el = document.querySelector(`.reader-flow [data-i="${i}"]`);
        el.scrollIntoView({ block: "center" });
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node && node.textContent.length < a + n) node = walker.nextNode();
        const r = document.createRange();
        r.setStart(node, a);
        r.setEnd(node, a + n);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      },
      [block, from, len],
    );
    await page.waitForSelector('[data-testid="selection-popup"]');
  };
  // Tap the middle of a highlight (of the chats', or the notes') whose text holds `holding`.
  const tapMark = async (name, holding) => {
    const at = await page.evaluate(
      ([n, h]) => {
        for (const r of CSS.highlights.get(n) || []) {
          if (h && !r.toString().includes(h)) continue;
          (r.startContainer.parentElement || r.startContainer).scrollIntoView({ block: "center" });
          const b = r.getClientRects()[0];
          return { x: b.left + Math.min(b.width / 2, 30), y: b.top + b.height / 2 };
        }
        return null;
      },
      [name, holding],
    );
    if (!at) throw new Error(`no ${name} highlight holding "${holding}"`);
    if (phone) await page.touchscreen.tap(at.x, at.y);
    else await page.mouse.click(at.x, at.y);
  };
  // A message's or a note's action: its button on a phone, its right-click menu on a desktop.
  const act = async (scope, testid, label) => {
    const el = typeof scope === "string" ? page.locator(scope).first() : scope;
    if (phone) await el.locator(`[data-testid="${testid}"]`).first().click();
    else await t.menu(el, label);
  };
  // What Copy puts on the clipboard is kept in window.__copied.
  const tapClipboard = () =>
    page.evaluate(() => {
      window.__copied = null;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s) => void (window.__copied = s) } });
    });
  const closePanel = async () => {
    await tap('[data-testid="chat-close"]');
    await page.waitForSelector(panel, { state: "detached" });
  };

  // ---------------------------------------------------------------- the Reader: what is there
  await step("reader: the bar, and the highlights already there", async () => {
    await page.goto(BASE + "/read/601");
    await page.waitForSelector('[data-testid="reader-unit"]');
    await page.waitForSelector('[data-testid="reader-tools"]');
    await page.waitForFunction(() => CSS.highlights.get("margin-chat")?.size === 1 && CSS.highlights.get("margin-note")?.size === 1);
    check("reader: the imported chat's passage highlighted", (await highlights("margin-chat")) === 1);
    check("reader: the note highlighted", (await highlights("margin-note")) === 1);
    await shot("chat-01-reader");
  });

  // ---------------------------------------------------------------- ask about a passage
  await step("ask: a passage in a new chat, the reply streaming", async () => {
    await select(1, 0, 53);
    check("select: the popup offers a chat and a note", (await count('[data-testid="sel-ask"]')) === 1 && (await count('[data-testid="sel-note"]')) === 1);
    check("select: nothing to add to yet", (await count('[data-testid="sel-add"]')) === 0);
    await shot("chat-02-selection", false);
    await tap('[data-testid="sel-ask"]');
    await page.waitForSelector(panel);
    check("ask: the passage waits in the box", /Sometimes we learn something/.test(await text('[data-testid="chat-draft-chip"]')));
    check("ask: the chat is about this chapter", /About this chapter/.test(await text(`${panel} .chat-facts`)));
    await tap('[data-testid="chat-send"]');
    await page.waitForFunction(() => (document.querySelector('[data-testid="chat-live"] .chat-reply')?.textContent || "").length > 20);
    await shot("chat-03-streaming", false);
    await replied(2);
    const sent = await lastSent();
    check("ask: sent with the passage, its formulas as TeX", sent.passages.length === 1 && sent.passages[0].kind === "text" && sent.passages[0].unit_id === 601 && /^Sometimes we learn something/.test(sent.passages[0].quote) && sent.passages[0].page === 59, JSON.stringify(sent));
    check("ask: no question with it", !sent.question);
    check("ask: the message, with its passage", /Explain this\./.test(await text(`${msgs}[data-role="user"]`)) && (await count(`${msgs}[data-role="user"] .chat-passage`)) === 1);
    check("ask: the reply in Markdown with maths", (await count(`${msgs}[data-role="assistant"] .katex`)) > 0);
    await page.waitForFunction(() => /Conditioning on what is known|Restricting to the cases/.test(document.querySelector('[data-testid="chat-title"]')?.textContent || ""));
    check("ask: the chat named after its first reply", true);
    await page.waitForFunction(() => CSS.highlights.get("margin-chat")?.size === 2);
    check("ask: the passage is highlighted now", (await highlights("margin-chat")) === 2);
    await shot("chat-04-replied");
  });

  // ---------------------------------------------------------------- stop, edit, a visualisation, regenerate
  await step("stop: what arrived is kept", async () => {
    // the box grows with what is typed, with no scrollbar, and shrinks back
    const boxSize = () => page.$eval('[data-testid="chat-input"]', (el) => ({ h: el.offsetHeight, scrolls: el.scrollHeight > el.clientHeight + 1 }));
    const one = await boxSize();
    await page.fill('[data-testid="chat-input"]', "A longer question.\nOver\nseveral\nlines");
    const four = await boxSize();
    check("grow: the box grows as lines are typed, with nothing hidden", four.h > one.h + 40 && !four.scrolls, JSON.stringify({ one, four }));
    await page.fill('[data-testid="chat-input"]', "Tell me everything about it");
    check("grow: and shrinks back to one line", (await boxSize()).h === one.h);
    await tap('[data-testid="chat-send"]');
    await page.waitForFunction(() => (document.querySelector('[data-testid="chat-live"] .chat-reply')?.textContent || "").length > 12);
    check("stop: Stop instead of Send while it comes", (await count('[data-testid="chat-stop"]')) === 1 && (await count('[data-testid="chat-send"]')) === 0);
    await tap('[data-testid="chat-stop"]');
    await page.waitForSelector(`${msgs}[data-role="assistant"][data-stopped="1"]`);
    const kept = await text(`${msgs}[data-stopped="1"] .chat-reply`);
    check("stop: the text that came is kept, marked stopped", kept.length > 5 && /stopped/.test(await text(`${msgs}[data-stopped="1"] .chat-msg-actions`)), kept);
    await shot("chat-05-stopped", false);
  });

  await step("a message's actions: buttons on a phone, its right-click menu on a desktop", async () => {
    const user = page.locator(`${msgs}[data-role="user"]`).nth(1);
    if (phone) {
      check("phone: Edit and Regenerate stay buttons", (await user.locator('[data-testid="chat-edit"]').count()) === 1 && (await count(`${msgs}[data-role="assistant"] [data-testid="chat-regenerate"]`)) >= 1);
    } else {
      check("desktop: no buttons under messages", (await count(`${msgs} [data-testid="chat-edit"], ${msgs} [data-testid="chat-regenerate"]`)) === 0);
      const labels = await t.menuLabels(user);
      check("desktop: a message's menu", labels.join("|") === "Copy|Edit", labels.join("|"));
      const reply = await t.menuLabels(page.locator(`${msgs}[data-role="assistant"]`).first());
      check("desktop: a reply's menu", reply.join("|") === "Copy|Regenerate", reply.join("|"));
      await tapClipboard();
      await t.menu(user, "Copy");
      check("desktop: Copy copies the message's text", (await page.evaluate(() => window.__copied)) === "Tell me everything about it", await page.evaluate(() => window.__copied));
      const first = page.locator(`${msgs}[data-role="user"]`).first();
      const passage = await t.menuLabels(first.locator(".chat-passage"));
      check("desktop: a passage's menu: the text, then the message's", passage.join("|") === "Show in the text|Copy passage|Copy|Edit", passage.join("|"));
      await shot("chat-05b-message-menu", false);
    }
  });

  await step("edit: a message sent again draws a visualisation", async () => {
    await act(page.locator(`${msgs}[data-role="user"]`).nth(1), "chat-edit", "Edit");
    await page.fill('[data-testid="chat-edit-input"]', "Can you draw it for me?");
    await tap('[data-testid="chat-edit-save"]');
    await page.waitForSelector(`${panel} [data-testid="chat-viz"] iframe`, { timeout: 20000 });
    await replied(4);
    check("edit: the stopped reply is gone", (await count(`${msgs}[data-stopped="1"]`)) === 0 && (await count(msgs)) === 4);
    check("edit: the message changed", /Can you draw it for me\?/.test(await text(`${msgs}[data-role="user"] >> nth=1`)));
    const sandbox = await page.getAttribute(`${panel} [data-testid="chat-viz"] iframe`, "sandbox");
    check("viz: a sandboxed frame, scripts only", sandbox === "allow-scripts", sandbox);
    const frame = page.frames().find((f) => f.url() === "about:srcdoc");
    await frame.waitForFunction(() => document.querySelectorAll("#faces .face").length === 6);
    check("viz: its code ran", /Chance of a six among them: 1 in 3/.test(await frame.textContent("#read")));
    check("viz: no network for it", /default-src 'none'/.test(await frame.getAttribute('meta[http-equiv="Content-Security-Policy"]', "content")));
    await frame.click("#even");
    check("viz: it can be played with", /1 in 6/.test(await frame.textContent("#read")));
    // as on claude.ai, the reply follows its message down only until the message reaches the top
    const askedInView = await page.$eval(".chat-messages", (el) => {
      const u = [...el.querySelectorAll('[data-role="user"]')].pop().getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return { inView: u.top >= box.top - 1 && u.top < box.bottom, overflows: el.scrollHeight > el.clientHeight };
    });
    check("viz: the message asked stays in view above its reply", askedInView.inView, JSON.stringify(askedInView));
    await shot("chat-06-viz", false);
    await page.click('[data-testid="viz-larger"]');
    await page.waitForSelector(".modal [data-testid] iframe, .modal iframe.viz-frame");
    await shot("chat-07-viz-larger", false);
    await page.click('.modal button:has-text("Close")');
  });

  await step("regenerate: the last reply asked again", async () => {
    const before = await count(msgs);
    await act(page.locator(`${msgs}[data-role="assistant"]`).last(), "chat-regenerate", "Regenerate");
    await page.waitForSelector('[data-testid="chat-live"]');
    await replied(before);
    check("regenerate: the reply replaced, not added", (await count(msgs)) === before);
    check("rename: no buttons by the title", (await count(`${panel} .chat-facts button`)) === 0);
    const head = await t.menuLabels('[data-testid="chat-head"]');
    check("the chat's menu, on its title", head.join("|") === "Rename|Delete…", head.join("|"));
    await t.menu('[data-testid="chat-head"]', "Rename");
    await page.fill('[data-testid="chat-rename-input"]', "The die, drawn");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('[data-testid="chat-title"]')?.textContent === "The die, drawn");
    check("rename: the new title", true);
  });

  // ---------------------------------------------------------------- a highlight reopens its chat
  await step("highlight: the imported chat reopens, and goes on live", async () => {
    await closePanel();
    await tapMark("margin-chat", "restrict attention");
    await page.waitForSelector(`${panel} [data-testid="chat-view"][data-chat="9001"]`);
    check("highlight: the chat it was asked in", /Why divide by the probability of B/.test(await text('[data-testid="chat-title"]')));
    check("highlight: brought over from Study Reader", /from Study Reader/.test(await text(`${panel} .chat-facts`)));
    await page.fill('[data-testid="chat-input"]', "And when the cases are not equally likely?");
    await tap('[data-testid="chat-send"]');
    await replied(4);
    check("imported: continued, its title kept", /Why divide by the probability of B/.test(await text('[data-testid="chat-title"]')));
    // Add a passage to the chat on screen.
    if (!phone) {
      await select(1, 75, 15);
      check("select: now something to add to", (await count('[data-testid="sel-add"]')) === 1);
      await tap('[data-testid="sel-add"]');
      check("add: the passage waits in this chat's box", (await count('[data-testid="chat-draft-chip"]')) === 1 && (await count(`${panel} [data-testid="chat-view"][data-chat="9001"]`)) === 1);
      await t.menu('[data-testid="chat-draft-chip"]', "Remove");
      check("add: Remove in the chip's menu takes it out", (await count('[data-testid="chat-draft-chip"]')) === 0);
    }
    await shot("chat-08-imported", false);
  });

  // ---------------------------------------------------------------- the list of chats
  await step("list: the book's chats, a throwaway chat", async () => {
    await tap('[data-testid="chat-tab-list"]');
    await page.waitForSelector('[data-testid="chat-list-item"]');
    const titles = await page.$$eval('[data-testid="chat-list-item"] .chat-list-title', (els) => els.map((e) => e.textContent.trim()));
    check("list: both chats, newest first", titles.length === 2 && /Why divide/.test(titles[0]) && titles[1] === "The die, drawn", titles.join(" | "));
    await shot("chat-09-list", false);
    await tap('[data-testid="chat-new-throwaway"]');
    await page.fill('[data-testid="chat-input"]', "Quick one: is 1/3 right?");
    await tap('[data-testid="chat-send"]');
    await replied(2);
    check("throwaway: marked, with a way to keep it", /throwaway/.test(await text(`${panel} .chat-facts`)) && (await count('[data-testid="chat-save"]')) === 1);
    const id = Number(await page.getAttribute('[data-testid="chat-view"]', "data-chat"));
    await tap('[data-testid="chat-tab-list"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-list-item"]').length === 2);
    check("throwaway: never listed", (await count('[data-testid="chat-list-item"]')) === 2);
    await closePanel();
    const gone = await page.evaluate((k) => window.__marginMock.chat(k).then(() => false, (e) => e.status === 404), id);
    check("throwaway: deleted once left", gone);
  });

  await step("list: a chat renamed and deleted from its menu", async () => {
    await tap('[data-testid="reader-chats"]');
    await page.waitForSelector('[data-testid="chat-list-item"]');
    const id = await page.getAttribute(`${panel} .chat-list > li:nth-child(2)`, "data-chat");
    const row = () => `${panel} .chat-list > li[data-chat="${id}"]`;
    const labels = await t.menuLabels(row());
    check("list: a chat's menu", labels.join("|") === "Open|Rename|Delete…", labels.join("|"));
    await t.menu(row(), "Rename");
    await page.fill('[data-testid="chat-rename-input"]', "The die, renamed");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="chat-list-item"] .chat-list-title')].some((e) => e.textContent.trim() === "The die, renamed"));
    check("list: renamed in place", true);
    await t.menu(row(), "Delete…");
    await page.waitForSelector(`${row()} [data-testid="chat-delete-yes"]`);
    await shot("chat-09b-list-delete", false);
    await page.click(`${row()} .chat-confirm button:has-text("Keep it")`);
    check("list: Keep it keeps it", (await count('[data-testid="chat-list-item"]')) === 2);
    await t.menu(row(), "Delete…");
    await page.click(`${row()} [data-testid="chat-delete-yes"]`);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-list-item"]').length === 1);
    check("list: deleted", !/The die, renamed/.test(await text(panel)));
    await closePanel();
  });

  // ---------------------------------------------------------------- notes
  await step("note: a selection noted, found from its highlight", async () => {
    await select(1, 166, 91);
    await tap('[data-testid="sel-note"]');
    await page.waitForSelector('[data-testid="note-new"]');
    await page.fill('[data-testid="note-body"]', "The question of the section: *how* beliefs should change.");
    await tap('[data-testid="note-save"]');
    await page.waitForSelector('[data-testid="note-new"]', { state: "detached" });
    await page.waitForFunction(() => CSS.highlights.get("margin-note")?.size === 2);
    check("note: highlighted in blue", (await highlights("margin-note")) === 2);
    const order = await page.$$eval('[data-testid="note-item"]', (els) => els.map((e) => e.textContent.replace(/\s+/g, " ")));
    check("notes: in reading order, the unplaced one apart", order.length === 3 && /how beliefs should change/.test(order[0]) && /Not the same as/.test(order[1]) && /exercise at the end/.test(order[2]), order.join(" | "));
    check("notes: the unplaced one under its own heading", /Check this against the exercise/.test(await text('[data-testid="notes-unplaced"]')));
    await shot("chat-10-notes", false);
    await closePanel();
    await tapMark("margin-note", "together, divided");
    await page.waitForSelector('[data-testid="note-item"].is-focused');
    check("note: its highlight opens it", /Not the same as/.test(await text('[data-testid="note-item"].is-focused')));
    const focused = '[data-testid="note-item"].is-focused';
    if (phone) check("note: Edit and Delete stay buttons on a phone", (await count(`${focused} [data-testid="note-edit"]`)) === 1 && (await count(`${focused} [data-testid="note-delete"]`)) === 1);
    else {
      check("note: no buttons on a desktop", (await count(`${focused} button`)) === 0);
      const labels = await t.menuLabels(focused);
      check("note: its menu", labels.join("|") === "Copy|Show in the text|Edit|Delete…", labels.join("|"));
      await tapClipboard();
      await t.menu(focused, "Copy");
      const copied = (await page.evaluate(() => window.__copied)) || "";
      check("note: Copy copies its Markdown", copied.startsWith("The share of the $B$ cases") && copied.includes("**Not** the same as"), copied);
    }
    await act(focused, "note-edit", "Edit");
    await page.fill('[data-testid="note-edit-body"]', "Edited: the share of the B cases.");
    await page.locator('[data-testid="note-item"].is-focused [data-testid="note-edit-save"]').click();
    await page.waitForFunction(() => /Edited: the share/.test(document.querySelector('[data-testid="note-item"].is-focused')?.textContent || ""));
    const download = page.waitForEvent("download");
    await tap('[data-testid="notes-export"]');
    const file = await download;
    check("export: a Markdown file named after the book", /notes\.md$/.test(file.suggestedFilename()), file.suggestedFilename());
    const md = require("fs").readFileSync(await file.path(), "utf8");
    check("export: in reading order, the unplaced last", /^# Notes on Odds & Ends/.test(md) && md.indexOf("how* beliefs") < md.indexOf("Edited: the share") && md.indexOf("Edited: the share") < md.indexOf("## Not placed in the text"), md.slice(0, 200));
    await closePanel();
  });

  // ---------------------------------------------------------------- a figure, once its passage is shown
  await step("figure: asked about once the question before it is answered", async () => {
    const fig = '.reader-flow [data-i="9"] [data-testid="reader-figure"]';
    check("figure: none shown before the questions", (await count(fig)) === 0);
    await page.locator('[data-testid="reader-stop"][data-kind="recall"] [data-testid="reader-no-idea"]').click();
    await page.waitForSelector('[data-testid="reader-stop"][data-kind="predict"]');
    await page.locator('[data-testid="reader-stop"][data-kind="predict"] [data-testid="reader-no-idea"]').click();
    await page.waitForSelector(fig);
    await page.locator(fig).scrollIntoViewIfNeeded();
    await shot("chat-11-figure", false);
    // Described in words, its text is selected with a long press: on a phone a button asks about
    // it; on a desktop its right-click menu does.
    if (phone) await tap('[data-testid="figure-ask"]');
    else {
      check("figure: no button on a desktop", (await count(`${fig} button`)) === 0);
      await t.menu(fig, "Ask about this figure");
    }
    await page.waitForSelector(panel);
    check("figure: waits in the box", /Figure 6\.1/.test(await text('[data-testid="chat-draft-chip"]')));
    await tap('[data-testid="chat-send"]');
    await replied(2);
    const sent = await lastSent();
    check("figure: sent as the figure", sent.passages.length === 1 && sent.passages[0].kind === "figure" && sent.passages[0].block === 9, JSON.stringify(sent.passages));
    check("figure: the reply about it", /draws all the cases/.test(await text(`${msgs}[data-role="assistant"]`)));
    await page.waitForFunction(() => /Reading the diagram/.test(document.querySelector('[data-testid="chat-title"]')?.textContent || ""));
    await shot("chat-12-figure-chat", false);
    await closePanel();
  });

  // ---------------------------------------------------------------- Practice
  await step("practice: a chat beside a problem, before and after it is answered", async () => {
    await page.evaluate(() => {
      history.pushState({}, "", "/practice?node=21");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector(".item-answer[data-item-id]");
    check("practice: the reader's panel closed on leaving", (await count(panel)) === 0);
    const itemId = Number(await page.getAttribute(".item-answer[data-item-id]", "data-item-id"));
    await tap('[data-testid="practice-chat"]');
    await page.waitForSelector('[data-testid="chat-question-chip"]');
    check("practice: the chip names the question, not answered yet", /not answered yet/.test(await text('[data-testid="chat-question-chip"]')));
    await page.fill('[data-testid="chat-input"]', "Where do I start?");
    await tap('[data-testid="chat-send"]');
    await replied(2);
    let sent = await lastSent();
    check("practice: sent with the question, not answered", sent.question && sent.question.item_id === itemId && sent.question.answered === false, JSON.stringify(sent.question));
    check("practice: a hint, not the answer", /A hint rather than the answer/.test(await text(`${msgs}[data-role="assistant"]`)));
    await shot("practice-chat-01-before");
    if (phone) await closePanel();
    await page.locator('[data-testid="no-idea"]').click();
    await page.waitForSelector('[data-testid="answer-result"]');
    if (phone) {
      // Back to the same chat: the newest of the book's.
      await page.locator('[data-testid="practice-chat"]').click();
      await tap('[data-testid="chat-tab-list"]');
      await tap('[data-testid="chat-list-item"]');
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-panel"] [data-testid="chat-msg"]').length === 2);
    }
    await page.waitForSelector('[data-testid="chat-question-chip"]');
    check("practice: the chip now says it is answered", !/not answered yet/.test(await text('[data-testid="chat-question-chip"]')));
    await page.fill('[data-testid="chat-input"]', "Why that answer?");
    await tap('[data-testid="chat-send"]');
    await replied(4);
    sent = await lastSent();
    check("practice: sent as answered", sent.question && sent.question.answered === true, JSON.stringify(sent.question));
    check("practice: the working after the answer", /here is the working/.test(await text(`${msgs}[data-role="assistant"] >> nth=1`)));
    await shot("practice-chat-02-after");
  });

  await step("practice: a card's chat", async () => {
    if ((await count(panel)) === 1) await closePanel();
    await page.evaluate(() => {
      history.pushState({}, "", "/practice?all=1");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.waitForSelector('[data-testid="card"], .item-answer[data-item-id]');
    // Up to the first card (problems passed with "I have no idea").
    for (let k = 0; k < 8 && (await count('[data-testid="card"]')) === 0; k++) {
      await page.locator('[data-testid="no-idea"]').click();
      await page.waitForSelector('[data-testid="answer-result"]');
      await page.locator('.item-answer button:has-text("Next question")').click();
      await page.waitForSelector('[data-testid="answer-result"]', { state: "detached" });
      await page.waitForSelector('[data-testid="card"], .item-answer[data-item-id], [data-testid="practice-done"]');
    }
    const cardId = Number(await page.getAttribute('[data-testid="card"]', "data-card-id"));
    await tap('[data-testid="practice-chat"]');
    await page.waitForSelector('[data-testid="chat-question-chip"]');
    await page.fill('[data-testid="chat-input"]', "A hint, please");
    await tap('[data-testid="chat-send"]');
    await replied(2);
    const sent = await lastSent();
    check("card: sent with the card, not answered", sent.question && sent.question.card_id === cardId && sent.question.answered === false, JSON.stringify(sent.question));
    // Without the chip, nothing of the question goes.
    await t.menu('[data-testid="chat-question-chip"]', "Send without the question");
    check("card: the question can be left out", (await count('[data-testid="chat-question-add"]')) === 1);
    await page.fill('[data-testid="chat-input"]', "Something else");
    await tap('[data-testid="chat-send"]');
    await replied(4);
    check("card: sent without it", !(await lastSent()).question);
    await shot("practice-chat-03-card");
  });

  // ---------------------------------------------------------------- no key, and the monthly limit
  // Settings is reached from the panel's link (the app's own navigation keeps the mock's state),
  // and the way back is the browser's.
  const askInReader = async () => {
    await page.waitForSelector('[data-testid="reader-unit"]');
    await select(1, 0, 53);
    await tap('[data-testid="sel-ask"]');
    await page.waitForSelector(panel);
  };
  await step("table: a passage from a table is sent and shown as a table", async () => {
    // a fresh start: no chat left open in the panel from the steps before
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.goto(BASE + "/read/602");
    await page.locator('[data-testid="reader-stop"][data-kind="recall"] [data-testid="reader-no-idea"]').click();
    await page.waitForSelector(".reader-table table");
    // from the second header cell to the last cell, as dragging over it would
    await page.evaluate(() => {
      const table = document.querySelector(".reader-table table");
      table.scrollIntoView({ block: "center" });
      const cells = table.querySelectorAll("th, td");
      const first = [...cells].find((c) => c.textContent.trim());
      const last = cells[cells.length - 1];
      const r = document.createRange();
      r.setStart(first.firstChild, 0);
      r.setEnd(last.lastChild, last.lastChild.textContent.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    });
    await page.waitForSelector('[data-testid="selection-popup"]');
    await tap('[data-testid="sel-ask"]');
    await page.waitForSelector(panel);
    await tap('[data-testid="chat-send"]');
    await page.waitForSelector(`${msgs}[data-role="user"] .chat-passage-text table`);
    await page.waitForSelector('[data-testid="chat-live"]', { state: "detached" });
    const quote = (await lastSent()).passages[0].quote;
    check(
      "table: sent as a Markdown table, a row a line",
      /^\| \| Test positive \| Test negative \| Total \|\n\| --- \| --- \| --- \| --- \|\n\| Condition \| 8 \| 2 \| 10 \|/.test(quote) && /\| Total \| 17 \| 83 \| 100 \|$/.test(quote),
      JSON.stringify(quote),
    );
    check("table: shown as a table in the message", (await page.locator(`${msgs}[data-role="user"]`).last().locator(".chat-passage-text table tr").count()) === 4);
    await shot("chat-15-table", false);
  });

  await step("no key: the panel says chats need one, and where it goes", async () => {
    await page.goto(BASE + "/read/601?mockchats=nokey");
    await askInReader();
    await page.waitForSelector('[data-testid="chat-needs-key"]');
    check("no key: said, with the way to Settings", /Chats need an API key/.test(await text('[data-testid="chat-needs-key"]')) && (await count('[data-testid="chat-needs-key"] a[href="/settings/claude"]')) === 1);
    check("no key: Send is off", await page.locator('[data-testid="chat-send"]').isDisabled());
    await shot("chat-13-needs-key", false);
    await tap('[data-testid="chat-needs-key"] a');
    await page.waitForSelector('[data-testid="claude-access"]');
    await page.fill('[data-testid="api-key-input"]', "sk-ant-api03-" + "x".repeat(30) + "WXYZ");
    await page.click('[data-testid="api-key-save"]');
    await page.waitForSelector('[data-testid="access-note"]');
    check("no key: saved on the plan, the switch untouched", (await page.getAttribute('[data-testid="claude-access"]', "data-mode")) === "subscription");
    await page.goBack();
    await askInReader();
    await page.waitForFunction(() => !document.querySelector('[data-testid="chat-needs-key"]') && !document.querySelector('[data-testid="chat-send"]').disabled);
    await tap('[data-testid="chat-send"]');
    await replied(2);
    check("no key: with one saved, the reply comes", (await count(`${msgs}[data-role="assistant"]`)) === 1);
  });

  await step("limit: this month's limit reached, then raised", async () => {
    await page.goto(BASE + "/read/601?mockchats=limit");
    await askInReader();
    await page.waitForSelector('[data-testid="chat-limit"]');
    const said = await text('[data-testid="chat-limit"]');
    check("limit: what was spent, the limit and when it lifts", /\$50\.18/.test(said) && /\$50\.00/.test(said) && /start again on (\d+ \w+|\w+ \d+)\./.test(said), said);
    check("limit: Send is off", await page.locator('[data-testid="chat-send"]').isDisabled());
    await shot("chat-14-limit", false);
    await tap('[data-testid="chat-limit"] a');
    await page.waitForFunction(() => /the limit\. New messages wait/.test(document.querySelector('[data-testid="chats-month"]')?.textContent || ""));
    check("limit: Settings says it is reached", true);
    await page.fill('[data-testid="config-chats"] [data-key="chat.monthly_usd"] input', "80");
    await page.click('[data-testid="config-chats"] button:has-text("Save")');
    await page.waitForSelector('[data-testid="config-chats"] :text("Saved.")');
    await page.goBack();
    await askInReader();
    await page.waitForFunction(() => !document.querySelector('[data-testid="chat-limit"]') && !document.querySelector('[data-testid="chat-send"]').disabled);
    await tap('[data-testid="chat-send"]');
    await replied(2);
    check("limit: raised, the reply comes", (await count(`${msgs}[data-role="assistant"]`)) === 1);
    await page.goto(BASE + "/read/601?mockchats=0");
  });

  await t.finish("chat");
})();
