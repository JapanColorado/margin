package main

import (
	"context"
	"fmt"
	"log"
	"regexp"
	"strings"
)

// Chats with Claude, beside the Reader and Practice (web/src/chat/). The server decides what Claude is given: here a
// message says only which passages, which section and which question it came with, and whether that question has been
// answered. A reply is shown a paragraph at a time, since the screen is slow to change.

type chatView struct {
	a        *app
	start    map[string]any // what a new chat is made with
	c        *chatDetail    // nil until the first message is sent
	unit     int            // the section it was opened from
	question func() *chatQuestion
	usage    *chatUsage
	draft    []passageIn
	field    field
	reply    string // of the reply on its way, its finished paragraphs
	busy     bool   // a message is being sent or answered
	stopping bool
	cancel   context.CancelFunc
	fetched  func() // takes over what was fetched for it, once it is on top
}

func (a *app) newChat(start map[string]any) *chatView {
	return &chatView{a: a, start: start, field: field{mode: "text", tall: true, hint: "Your message"}}
}

func (v *chatView) title() string {
	if v.c != nil && v.c.Title != "" {
		return v.c.Title
	}
	return "New chat"
}

// showChat opens a chat as the server has it now.
func (a *app) showChat(v *chatView, replace bool) {
	a.open("Opening the chat…", replace, func() (view, error) {
		u, err := call[chatUsage](a.api, "GET", "/api/chats/usage", nil)
		if err != nil {
			return nil, err
		}
		w := *v
		w.usage = u
		if v.c != nil {
			if w.c, err = call[chatDetail](a.api, "GET", "/api/chats/"+itoa(v.c.ID), nil); err != nil {
				return nil, err
			}
		}
		a.lay(&w)
		v.fetched = func() { v.usage, v.c = w.usage, w.c }
		return v, nil
	})
}

func (a *app) openChat(id, unit int) {
	v := a.chat
	if v == nil || v.c == nil || v.c.ID != id {
		v = a.newChat(nil)
		v.c = &chatDetail{ID: id}
	}
	v.unit = unit
	if unit > 0 {
		a.chat = v
	}
	a.showChat(v, false)
}

// askAbout takes a passage of the section to the Reader's chat, which goes on for as long as its chapter is read.
func (a *app) askAbout(r *reader, ps ...passageIn) {
	v := a.chat
	if v == nil || v.start["chapter"] != r.u.ChapterID {
		v = a.newChat(map[string]any{"unit_id": r.u.ID, "chapter": r.u.ChapterID})
		a.chat = v
	}
	v.unit = r.u.ID
	v.draft = append(v.draft, ps...)
	a.showChat(v, false)
}

func (v *chatView) opened() {
	a := v.a
	v.fetched()
	switch {
	case v.c != nil && v.c.Reply != nil:
		a.at[v] = fmt.Sprintf("m%d.0", max(0, len(v.c.Messages)-1))
		v.follow("GET", nil)
	case len(v.draft) > 0 || v.c == nil:
		a.at[v] = "draft.0"
	default:
		a.at[v] = fmt.Sprintf("m%d.0", max(0, len(v.c.Messages)-1))
	}
}

// closed: the reply goes on being written on the server.
func (v *chatView) closed() {
	if v.cancel != nil {
		v.cancel()
	}
	v.busy, v.stopping, v.reply = false, false, ""
}

func (v *chatView) blocked() string {
	switch u := v.usage; {
	case u == nil:
	case !u.HasKey:
		return "Chats need an API key. Add one in Margin's Settings on a computer or phone."
	case u.Over:
		return fmt.Sprintf("This month's chats have reached their limit: $%.2f of $%.2f.", u.Spent, u.Limit)
	}
	return ""
}

func (v *chatView) send() {
	if text := strings.TrimSpace(v.field.text); text != "" || len(v.draft) > 0 {
		body := map[string]any{"text": text, "passages": append([]passageIn{}, v.draft...)}
		if v.question != nil {
			body["question"] = v.question()
		}
		if v.unit > 0 {
			body["unit_id"] = v.unit
		}
		v.follow("POST", body)
	}
}

// follow sends a message (POST) or picks up a reply on its way (GET), and shows what comes.
func (v *chatView) follow(method string, body map[string]any) {
	a := v.a
	ctx, cancel := context.WithCancel(context.Background())
	v.cancel, v.busy, v.stopping, v.reply = cancel, true, false, ""
	id := 0
	if v.c != nil {
		id = v.c.ID
	}
	post := func(f func()) {
		a.todo <- func() {
			if ctx.Err() != nil {
				return // left, or a later call has taken over
			}
			if f(); a.top() == view(v) && a.focus == nil {
				a.render()
			}
		}
	}
	a.running++
	go func() {
		err := v.read(ctx, method, id, body, post)
		a.todo <- func() {
			a.running--
			if ctx.Err() != nil {
				return
			}
			cancel()
			v.busy, v.stopping, v.reply = false, false, ""
			if err != nil {
				a.failed(err, func() { a.fault = ""; a.showChat(v, true) })
				return
			}
			if a.top() == view(v) && a.focus == nil {
				a.render()
			}
		}
	}()
}

// read runs beside the loop.
func (v *chatView) read(ctx context.Context, method string, id int, body map[string]any, post func(func())) error {
	a := v.a
	if id == 0 {
		start := map[string]any{}
		for k, x := range v.start {
			if k != "chapter" {
				start[k] = x
			}
		}
		c, err := call[chatDetail](a.api, "POST", "/api/chats", start)
		if err != nil {
			return err
		}
		id = c.ID
		post(func() { v.c = c })
	}
	path := fmt.Sprintf("/api/chats/%d/messages", id)
	for try := 0; ; try++ {
		if method == "GET" {
			path = fmt.Sprintf("/api/chats/%d/stream", id)
		}
		text, shown := "", 0
		failed := false
		ended, err := a.api.events(ctx, method, path, body, func(e chatEvent) {
			switch e.Type {
			case "delta":
				text += e.Text
				if n := strings.LastIndex(text, "\n\n"); n > shown && strings.Count(text[:n], "$$")%2 == 0 {
					shown = n
					s := forReading(text[:n])
					a.kit.flow(a.width()).md(s, mdOpts{}) // its formulas are drawn before it is shown
					post(func() { v.reply = s })
				}
			case "user", "done", "stopped", "error":
				m := e.Message
				if m == nil {
					return
				}
				failed = failed || e.Type == "error"
				a.kit.flow(a.width()).md(forReading(m.Text), mdOpts{})
				post(func() {
					v.add(*m)
					if e.Type == "user" {
						if len(v.draft) > 0 {
							a.marksStale = true
						}
						if method == "POST" {
							v.draft, v.field.text = nil, ""
						}
						a.at[v] = fmt.Sprintf("m%d.0", len(v.c.Messages)-1)
					} else {
						v.reply = ""
					}
				})
			case "title":
				post(func() { v.c.Title = e.Title })
			}
		})
		if ctx.Err() != nil {
			return nil
		}
		if failed { // it may be the month's limit
			if u, err := call[chatUsage](a.api, "GET", "/api/chats/usage", nil); err == nil {
				post(func() { v.usage = u })
			}
		}
		if ended {
			return nil
		}
		if err != nil && (method == "POST" || try >= 3) {
			return err
		}
		// The connection dropped: what has been written since, and the rest as it comes.
		log.Printf("chat %d: the reply's stream broke off", id)
		c, err := call[chatDetail](a.api, "GET", fmt.Sprintf("/api/chats/%d", id), nil)
		if err != nil {
			return err
		}
		post(func() { v.c, v.reply = c, "" })
		if c.Reply == nil || try >= 3 {
			return nil
		}
		method, body = "GET", nil
	}
}

// add puts a message at the end, or in its own place when it is there already.
func (v *chatView) add(m chatMessage) {
	for i := range v.c.Messages {
		if v.c.Messages[i].ID == m.ID {
			v.c.Messages[i] = m
			return
		}
	}
	v.c.Messages = append(v.c.Messages, m)
}

func (v *chatView) stop() {
	a, id := v.a, v.c.ID
	v.stopping = true
	a.beside(func() func() {
		if _, err := call[any](a.api, "POST", fmt.Sprintf("/api/chats/%d/stop", id), nil); err != nil {
			log.Printf("stop: %v", err)
			return func() { v.stopping = false; a.render() }
		}
		return nil
	})
	a.render()
}

var drawing = regexp.MustCompile("(?s)```visualization[ \t]*([^\n]*)\n.*?(?:\n```|$)")

// forReading leaves out of a reply the interactive drawings, which need a browser.
func forReading(md string) string {
	return drawing.ReplaceAllString(md, "*Interactive drawing: $1 (open this chat in a browser to see it)*\n")
}

func (v *chatView) menu() []button {
	a := v.a
	bs := []button{}
	if v.start != nil {
		bs = append(bs, button{label: "New chat", do: func() {
			n := a.newChat(v.start)
			n.unit, n.question = v.unit, v.question
			if a.chat == v {
				a.chat = n
			}
			for _, w := range a.stack {
				if p, ok := w.(*practice); ok && p.chat == v {
					p.chat = n
				}
			}
			a.showChat(n, true)
		}})
	}
	if v.c != nil {
		if b := v.c.BookID; b != nil {
			bs = append(bs, button{label: "This book's chats", do: func() { a.chats(*b) }})
		}
		bs = append(bs, button{label: "Delete chat", do: func() {
			a.confirm("Delete this chat?", "Delete", func() {
				a.work("Deleting…", func() (func(), error) {
					_, err := call[any](a.api, "DELETE", "/api/chats/"+itoa(v.c.ID), nil)
					return func() {
						a.marksStale = true
						v.c = nil
						if a.chat == v {
							a.chat = nil
						}
						for _, w := range a.stack {
							if p, ok := w.(*practice); ok && p.chat == v {
								p.chat = nil
							}
						}
						a.leave()
					}, err
				})
			})
		}})
	}
	return bs
}

func (v *chatView) build(f *flow) {
	a := v.a
	n := 0
	if v.c != nil {
		n = len(v.c.Messages)
		for i := range v.c.Messages {
			m := &v.c.Messages[i]
			f.mark("m" + itoa(i))
			if i > 0 {
				f.gap(50)
			}
			switch m.Role {
			case "user":
				f.rule(mid)
				f.gap(24)
				f.label("You")
				for _, p := range m.Passages {
					f.quote(p.Quote, p.Page)
					f.gap(16)
				}
				if m.Question != nil {
					f.small("With the question on screen")
					f.gap(10)
				}
				f.lines(m.Text)
				f.keepLast()
			case "error":
				f.box("", 30, 0, 3, black, nil, func(in *flow) { in.small(m.Text) }, nil)
			default:
				f.label("Claude")
				f.md(forReading(m.Text), mdOpts{})
				if m.Stopped {
					f.gap(16)
					f.small("Stopped")
				}
			}
		}
	}
	if v.busy {
		f.mark("reply")
		f.gap(40)
		if v.reply != "" {
			f.label("Claude")
			f.md(v.reply, mdOpts{})
			f.gap(30)
		}
		f.small("Claude is writing…")
		f.gap(24)
		b := button{label: "Stop"}
		if v.c != nil && !v.stopping {
			b.do = v.stop
		}
		f.buttons([]button{b}, false)
		return
	}
	f.mark("draft")
	if n > 0 {
		f.gap(60)
		f.rule(mid)
		f.gap(24)
	}
	if why := v.blocked(); why != "" {
		f.small(why)
		return
	}
	for i := range v.draft {
		p := &v.draft[i]
		if p.Kind == "figure" {
			f.small(map[bool]string{true: "Figure", false: p.label}[p.label == ""])
		} else {
			f.quote(p.Quote, p.Page)
		}
		f.gap(10)
		f.buttons([]button{{label: "Remove", do: func() { v.draft = append(append([]passageIn{}, v.draft[:i]...), v.draft[i+1:]...); a.render() }}}, false)
		f.gap(24)
		f.keepLast()
	}
	if v.question != nil {
		f.small("About the question on screen")
		f.gap(14)
		f.keepLast()
	}
	a.fieldRow(f, &v.field)
	f.mark("send")
	f.gap(26)
	b := button{label: "Send", primary: true}
	if strings.TrimSpace(v.field.text) != "" || len(v.draft) > 0 {
		b.do = v.send
	}
	f.buttons([]button{b}, false)
}

// lines sets plain text as it was typed.
func (f *flow) lines(s string) {
	var runs []run
	for i, l := range strings.Split(strings.TrimSpace(s), "\n") {
		if i > 0 {
			runs = append(runs, run{Br: 1})
		}
		runs = append(runs, run{S: l})
	}
	f.para(runs, style{fam: 'u', size: f.size * 9 / 10}, 0, false, 140, nil, nil)
}

// ---------- lists of chats ----------

type chatsView struct {
	a    *app
	book int // 0: all
	list []chatDetail
}

func (v *chatsView) title() string { return "Chats" }

func (a *app) fetchChats(book int) ([]chatDetail, error) {
	path := "/api/chats"
	if book > 0 {
		path += "?book_id=" + itoa(book)
	}
	r, err := call[struct {
		Chats []chatDetail `json:"chats"`
	}](a.api, "GET", path, nil)
	if err != nil {
		return nil, err
	}
	return r.Chats, nil
}

func (a *app) chats(book int) {
	a.open("Opening the chats…", false, func() (view, error) {
		l, err := a.fetchChats(book)
		return &chatsView{a, book, l}, err
	})
}

func (v *chatsView) resumed() {
	v.a.work("Loading…", func() (func(), error) {
		l, err := v.a.fetchChats(v.book)
		return func() { v.list = l }, err
	})
}

func (v *chatsView) build(f *flow) {
	if len(v.list) == 0 {
		f.small("No chats yet.")
		return
	}
	for _, c := range v.list {
		f.mark("c" + itoa(c.ID))
		day := c.Updated
		if len(day) > 10 {
			day = day[:10]
		}
		f.entry(c.Title, day, func() { v.a.openChat(c.ID, 0) })
	}
}
