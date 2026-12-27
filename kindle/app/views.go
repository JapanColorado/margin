package main

import (
	"fmt"
	"image"
	"log"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

type imageGray = image.Gray

func itoa(n int) string          { return strconv.Itoa(n) }
func pathEscape(s string) string { return url.PathEscape(s) }
func plural(n int, s string) string {
	if n == 1 {
		return "1 " + s
	}
	return itoa(n) + " " + s + "s"
}

// ---------- signing in ----------

type signIn struct {
	a     *app
	email field
	code  field
	sent  bool
}

func newSignIn(a *app) *signIn {
	v := &signIn{a: a}
	v.email = field{mode: "email", hint: "Email address", enter: v.send}
	v.code = field{mode: "code", hint: "Code", enter: v.enter}
	return v
}

func (v *signIn) title() string { return "Sign in" }

func (v *signIn) send() {
	mail := strings.TrimSpace(v.email.text)
	if !strings.Contains(mail, "@") {
		return
	}
	v.a.work("Sending the code…", func() (func(), error) {
		if err := v.a.api.sendCode(mail); err != nil {
			return nil, err
		}
		return func() { v.sent = true; v.code.text = ""; v.a.edit(&v.code) }, nil
	})
}

func (v *signIn) enter() {
	if strings.TrimSpace(v.code.text) == "" {
		return
	}
	v.a.work("Signing in…", func() (func(), error) {
		err := v.a.api.enterCode(v.code.text)
		return func() { v.a.stack = nil; v.a.start() }, err
	})
}

func (v *signIn) build(f *flow) {
	f.gap(1)
	f.say("Margin", style{fam: 's', b: true, size: 84}, false)
	f.gap(40)
	if !v.sent {
		f.label("Email address")
		v.a.fieldRow(f, &v.email)
		f.gap(30)
		b := button{label: "Email me a code", primary: true}
		if strings.Contains(v.email.text, "@") {
			b.do = v.send
		}
		f.buttons([]button{b}, false)
		return
	}
	f.label("Code sent to " + strings.TrimSpace(v.email.text))
	v.a.fieldRow(f, &v.code)
	f.gap(30)
	b := button{label: "Sign in", primary: true}
	if v.code.text != "" {
		b.do = v.enter
	}
	f.buttons([]button{b, {label: "Use another address", do: func() { v.sent = false; v.a.render() }}}, false)
}

// ---------- home ----------

type home struct {
	a    *app
	data *today
}

func (v *home) title() string { return "Margin" }

// start opens the home screen (or, signed out, the sign-in one).
func (a *app) start() {
	v := &home{a: a}
	a.stack = []view{v}
	v.reload()
}

func (v *home) reload() {
	a := v.a
	a.turns = clearEvery
	a.work("Loading…", func() (func(), error) {
		if a.api.cookie == "" && a.api.token == "" && a.api.base.Scheme == "https" {
			return nil, errSignedOut
		}
		d, err := call[today](a.api, "GET", "/api/today", nil)
		if err != nil {
			return nil, err
		}
		if a.levels == nil {
			if s, err := call[struct {
				Levels []float64 `json:"calibration_levels"`
			}](a.api, "GET", "/api/settings", nil); err == nil {
				a.levels = s.Levels
			}
		}
		return func() { v.data = d }, nil
	})
}

func (v *home) resumed() { v.reload() }

func (v *home) build(f *flow) {
	if v.data == nil {
		return
	}
	a := v.a
	p := v.data.Practice
	f.mark("practice")
	f.say("Practice", style{fam: 's', b: true, size: 64}, false)
	f.gap(10)
	var parts []string
	if n := p.Due + p.Practice + p.Prove; n > 0 {
		parts = append(parts, plural(n, "problem"))
	}
	if n := p.CardsDue + p.CardsNew; n > 0 {
		parts = append(parts, plural(n, "card"))
	}
	if len(parts) == 0 {
		parts = []string{"Nothing due"}
	}
	f.small(strings.Join(parts, " · "))
	f.gap(26)
	f.buttons([]button{{label: "Start practice", primary: true, do: a.practise}, {label: "What to practise", do: a.chooseScope}, {label: "Chats", do: func() { a.chats(0) }}}, false)
	for _, b := range v.data.Books {
		f.mark("book" + itoa(b.ID))
		f.gap(50)
		f.rule(mid)
		f.gap(40)
		f.keepLast()
		f.say(b.Title, style{fam: 's', b: true, size: 54}, false)
		f.keepLast()
		f.gap(10)
		bs := []button{{label: "Contents", do: func() { a.book(b.ID) }}}
		if b.Read != nil {
			ch := b.Read.ChapterTitle
			if b.Read.ChapterNumber != nil {
				ch = itoa(*b.Read.ChapterNumber) + ". " + ch
			}
			f.small(ch)
			f.small(fmt.Sprintf("%s · %d min", b.Read.UnitTitle, max(1, int(math.Round(b.Read.Minutes)))))
			id := b.Read.UnitID
			bs = append([]button{{label: "Continue reading", primary: true, do: func() { a.read(id, false) }}}, bs...)
		}
		f.keepLast()
		if b.Sections.Total > 0 {
			f.small(fmt.Sprintf("%d of %d sections read", b.Sections.Read, b.Sections.Total))
			f.keepLast()
		}
		f.gap(26)
		f.keepLast()
		f.buttons(bs, false)
	}
	f.mark("foot")
	f.gap(60)
	f.buttons([]button{{label: "Refresh", do: v.reload}}, false)
}

// ---------- contents ----------

type bookView struct {
	a *app
	b *book
}

func (v *bookView) title() string { return v.b.Title }

func (a *app) book(id int) {
	a.open("Opening the book…", false, func() (view, error) {
		b, err := call[book](a.api, "GET", "/api/books/"+itoa(id), nil)
		return &bookView{a, b}, err
	})
}

// entry is one line of a list, with its state on the right.
func (f *flow) entry(name, state string, do func()) {
	st, sub := style{fam: 's', size: 48}, style{fam: 'u', size: 36}
	ink := uint8(black)
	if do == nil {
		ink = mid
	}
	right := f.fonts.width(sub, state)
	name = f.fonts.clip(st, name, f.w-right-50)
	r := row{h: 116, draw: func(c *canvas, x, y int) {
		f.fonts.text(c, st, name, x, y+74, ink)
		f.fonts.text(c, sub, state, x+f.w-right, y+72, dark)
		c.fill(x, y+114, f.w, 2, light)
	}}
	if do != nil {
		r.hits = []hit{{image.Rect(0, 0, f.w, 116), tap(do), name}}
	}
	f.add(r)
}

func (v *bookView) build(f *flow) {
	f.mark("do")
	f.buttons([]button{{label: "Notes", do: func() { v.a.notes(v.b.ID) }}, {label: "Chats", do: func() { v.a.chats(v.b.ID) }}}, false)
	f.gap(20)
	for _, c := range v.b.Chapters {
		if c.Matter {
			continue
		}
		f.mark("c" + itoa(c.ID))
		name := c.Title
		if c.Number != nil {
			name = itoa(*c.Number) + ". " + name
		}
		state := ""
		if r := c.Reading; r != nil {
			switch {
			case r.Done:
				state = "Read"
			case len(r.After) > 0:
				state = "Not open yet"
			case r.Units > 0:
				state = fmt.Sprintf("%d of %d", r.Read, r.Units)
			}
		}
		f.entry(name, state, func() { v.a.chapter(c.ID, false) })
	}
}

type chapterView struct {
	a *app
	c *contents
}

func (v *chapterView) title() string { return v.c.Title }

func (a *app) chapter(id int, replace bool) {
	a.open("Opening the chapter…", replace, func() (view, error) {
		c, err := call[contents](a.api, "GET", "/api/chapters/"+itoa(id)+"/reader", nil)
		return &chapterView{a, c}, err
	})
}

func (v *chapterView) build(f *flow) {
	if len(v.c.Units) == 0 {
		f.small("The chapter's text is being prepared.")
		f.gap(30)
		f.buttons([]button{{label: "Look again", do: func() { v.a.chapter(v.c.ID, true) }}}, false)
		return
	}
	for _, u := range v.c.Units {
		f.mark("u" + itoa(u.ID))
		state := fmt.Sprintf("%d min", max(1, int(math.Round(u.Minutes))))
		if u.ReadAt != nil {
			state = "Read"
		}
		f.entry(u.Title, state, func() { v.a.read(u.ID, false) })
	}
}

// ---------- the Reader ----------

type reader struct {
	a       *app
	u       *unit
	mu      sync.Mutex
	answers map[int]*answering // by question
	skipped map[int]bool       // old ladder stops passed over
	folds   map[int]bool       // folded blocks opened
	ended   bool
	from    string    // the row to open it at
	marks   unitMarks // its notes, and what chats asked about
}

func (v *reader) title() string { return v.u.ChapterTitle }

func (a *app) read(id int, replace bool) {
	a.open("Opening the section…", replace, func() (view, error) { return a.fetchUnit(id) })
}

// readAt opens a section at one of its blocks.
func (a *app) readAt(id, block int) {
	a.open("Opening the section…", false, func() (view, error) {
		v, err := a.fetchUnit(id)
		if err == nil {
			v.from = fmt.Sprintf("b%d.0", block)
		}
		return v, err
	})
}

func (v *reader) opened() {
	if v.from != "" {
		v.a.at[v] = v.from
	}
}

func (a *app) fetchUnit(id int) (*reader, error) {
	u, err := call[unit](a.api, "GET", "/api/reader/units/"+itoa(id), nil)
	if err != nil {
		return nil, err
	}
	v := &reader{a: a, u: u, answers: map[int]*answering{}, skipped: map[int]bool{}, folds: map[int]bool{}}
	if m, err := call[unitMarks](a.api, "GET", fmt.Sprintf("/api/reader/units/%d/marks", id), nil); err == nil {
		v.marks = *m
	} else {
		log.Printf("marks: %v", err) // the section reads without them
	}
	return v, nil
}

func (v *reader) menu() []button {
	a, u := v.a, v.u
	return []button{
		{label: "Ask Claude", do: func() { a.askAbout(v) }},
		{label: "Notes", do: func() { a.notes(u.BookID) }},
		{label: "Chats", do: func() { a.chats(u.BookID) }},
	}
}

func (v *reader) state(id int) *answering {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.answers[id] == nil {
		v.answers[id] = newAnswering()
	}
	return v.answers[id]
}

func (v *reader) dealt(s *stop) bool {
	if s.Kind != "ladder" {
		return s.Result != nil
	}
	if v.skipped[s.ID] {
		return true
	}
	for _, r := range s.Rungs {
		for _, st := range r.Steps {
			if st.State == "ask" {
				return false
			}
		}
	}
	return true
}

var notWord = regexp.MustCompile(`[^a-z0-9]+`)

func sameTitle(a, b string) bool {
	n := func(s string) string { return strings.TrimSpace(notWord.ReplaceAllString(strings.ToLower(s), " ")) }
	return n(a) == n(b)
}

func (v *reader) build(f *flow) {
	u := v.u
	f.mark("title")
	f.say(u.Title, style{fam: 's', b: true, size: f.size * 14 / 10}, false)
	f.gap(8)
	var facts []string
	if u.Paged && u.PageStart != nil {
		s := "p. " + itoa(*u.PageStart)
		if u.PageEnd != nil && *u.PageEnd != *u.PageStart {
			s = fmt.Sprintf("pp. %d–%d", *u.PageStart, *u.PageEnd)
		}
		facts = append(facts, s)
	}
	facts = append(facts, fmt.Sprintf("%d min", max(1, int(math.Round(u.Minutes)))))
	if u.NStops > 0 {
		facts = append(facts, plural(u.NStops, "question"))
	}
	if u.Status == "text" && !u.Plain {
		facts = append(facts, map[bool]string{true: "questions being written", false: "no questions yet"}[u.Writing])
	}
	f.small(strings.Join(facts, " · "))
	f.gap(f.size * 8 / 10)

	refs := map[string]int{}
	var keys []string
	for i, r := range u.Refs {
		refs[r.Key] = i
		keys = append(keys, r.Key)
	}
	o := mdOpts{figs: keys, onFig: func(k string) {
		if i, ok := refs[k]; ok {
			r := u.Refs[i]
			v.a.open("Opening the figure…", false, func() (view, error) { return &figureView{r.Block, r.UnitID}, nil })
		}
	}}

	next, open := 0, false
	stops := func(upTo int) {
		for !open && next < len(u.Stops) && u.Stops[next].After <= upTo {
			s := &u.Stops[next]
			next++
			v.stop(f, s)
			open = !v.dealt(s)
		}
	}
	stops(-1)
	for i := range u.Blocks {
		b := &u.Blocks[i]
		stops(b.I - 1)
		if open {
			break
		}
		if b.Type != "hidden" && !(i == 0 && b.Type == "heading" && sameTitle(b.MD, u.Title)) {
			if u.Paged && b.Page != nil {
				f.page = *b.Page
			}
			f.mark("b" + itoa(b.I))
			v.block(f, b, u.ID, o)
			for _, h := range u.Ahead {
				if h.After == b.I {
					f.mark(fmt.Sprintf("a%d-%d", h.UnitID, h.Block.I))
					v.block(f, &h.Block, h.UnitID, o)
				}
			}
		}
		stops(b.I)
		if open {
			break
		}
	}
	stops(1 << 30)
	if open {
		return
	}
	f.mark("end")
	f.gap(50)
	if !v.ended {
		f.buttons([]button{{label: "Next", primary: true, do: v.finish}}, false)
		return
	}
	f.rule(mid)
	f.gap(30)
	if u.Next == nil {
		f.say("End of the chapter", style{fam: 's', b: true, size: 56}, false)
	}
	bs := []button{{label: "Start practice", do: v.a.practise}}
	if n := u.NextChapter; n != nil {
		f.gap(10)
		f.small("Next: " + n.Title)
		bs = append([]button{{label: "Next chapter", primary: true, do: func() {
			if n.UnitID != nil {
				v.a.read(*n.UnitID, true)
			} else {
				v.a.chapter(n.ID, true)
			}
		}}}, bs...)
	}
	f.gap(26)
	f.buttons(bs, false)
}

func (v *reader) block(f *flow, b *unitBlock, unitID int, o mdOpts) {
	if b.Role == "described" {
		return
	}
	if (b.Role == "cut" || b.Role == "aside") && !v.folds[b.I] {
		kind := map[string]string{"cut": "Filler", "aside": "Aside"}[b.Role]
		words := strings.Fields(strings.NewReplacer("**", "", "`", "", "$", "", "> ", "").Replace(b.MD))
		if len(words) > 9 {
			words = append(words[:9], "…")
		}
		st := style{fam: 'u', size: 38}
		s := f.fonts.clip(st, "▸ "+kind+": "+strings.Join(words, " "), f.w)
		f.add(row{h: 80, draw: func(c *canvas, x, y int) { f.fonts.text(c, st, s, x, y+52, dark) },
			hits: []hit{{image.Rect(0, 0, f.w, 80), tap(func() { v.folds[b.I] = true; v.a.render() }), "fold"}}})
		f.gap(f.size * 6 / 10)
		return
	}
	if unitID == v.u.ID && b.Type != "figure" {
		f.track = newTracker(b)
		defer func() { f.track = nil }()
	}
	switch b.Type {
	case "heading":
		f.gap(f.size)
		level := 2
		if b.Level != nil {
			level = max(2, min(4, *b.Level))
		}
		o.bold, o.size = true, f.size*[]int{0, 0, 125, 112, 104}[level]/100
		f.md(b.MD, o)
		f.gap(f.size * 5 / 10)
		f.keepLast()
	case "figure":
		from := len(f.rows)
		drawFigure(f, b, unitID)
		for i := from; i < len(f.rows); i++ {
			f.rows[i].fig = &figureRef{unitID, b.I, b.Label}
		}
		f.gap(f.size * 8 / 10)
	default:
		f.md(b.MD, o)
		f.gap(f.size * 7 / 10)
	}
}

// drawFigure is the book's drawing, or its description where there is none.
func drawFigure(f *flow, b *unitBlock, unitID int) {
	if b.Image {
		if img := f.image(fmt.Sprintf("/api/reader/units/%d/figures/%d", unitID, b.I)); img != nil {
			f.picture(img, 1300, b.Label)
			return
		}
	}
	t := strings.TrimSpace(b.MD)
	if strings.HasPrefix(t, "[") && strings.HasSuffix(t, "]") {
		t = t[1 : len(t)-1]
	}
	name := b.Label
	if name == "" {
		name = "Figure"
	} else if strings.HasPrefix(strings.ToLower(t), strings.ToLower(name)) {
		t = strings.TrimLeft(t[len(name):], " :.\n")
	}
	f.label(name)
	f.md(t, mdOpts{})
}

type figureView struct {
	b    unitBlock
	unit int
}

func (v *figureView) title() string {
	if v.b.Label != "" {
		return v.b.Label
	}
	return "Figure"
}
func (v *figureView) build(f *flow) { drawFigure(f, &v.b, v.unit) }

var stopNames = map[string]string{"recall": "Check yourself", "predict": "Before you read on", "example": "Your turn", "ladder": "Your turn"}

func (v *reader) stop(f *flow, s *stop) {
	id := "s" + itoa(s.ID)
	f.mark(id)
	f.gap(f.size / 2)
	f.rule(black)
	f.gap(24)
	f.keepLast()
	f.label(stopNames[s.Kind])
	if s.Kind != "ladder" {
		if s.Item != nil {
			v.question(f, id, s.Item, s.Result, "", s.Kind == "predict")
		}
	} else {
		for r := range s.Rungs {
			g := &s.Rungs[r]
			ask := false
			for _, st := range g.Steps {
				ask = ask || st.State == "ask"
			}
			if ask && v.skipped[s.ID] {
				break
			}
			f.mark(fmt.Sprintf("%s-%d", id, r))
			f.say(g.Title, style{fam: 's', b: true, size: f.size}, false)
			f.md(g.Setup, mdOpts{})
			for k, st := range g.Steps {
				f.mark(fmt.Sprintf("%s-%d-%d", id, r, k))
				f.gap(24)
				f.say(fmt.Sprintf("%d. %s", k+1, st.Name), style{fam: 'u', b: true, size: 40}, false)
				if st.State == "shown" {
					f.md(st.Work, mdOpts{})
				} else if st.Item != nil && (st.State == "ask" || st.State == "done") {
					v.question(f, fmt.Sprintf("%s-%d-%d", id, r, k), st.Item, st.Result, st.Work, false)
				}
			}
			f.gap(30)
			if ask {
				break
			}
		}
		if !v.dealt(s) {
			f.buttons([]button{{label: "Skip these problems", do: func() { v.skipped[s.ID] = true; v.a.render() }}}, false)
		}
	}
	f.mark(id + "e")
	f.gap(24)
	f.rule(black)
	f.gap(f.size * 8 / 10)
}

func (v *reader) question(f *flow, id string, it *item, res *result, work string, predict bool) {
	a := v.a
	s := v.state(it.ID)
	a.prompt(f, it)
	if res == nil {
		a.ask(f, it, s, func(body map[string]any, label string) {
			a.work(label, func() (func(), error) {
				r, err := call[readerAnswer](a.api, "POST", fmt.Sprintf("/api/reader/items/%d/answer", it.ID), body)
				if err != nil {
					return nil, err
				}
				if r.Unit != nil { // its new text laid out before it shows
					a.lay(&reader{a: a, u: r.Unit, answers: map[int]*answering{}, skipped: v.skipped, folds: v.folds})
				}
				return func() {
					if r.Unit != nil {
						v.u = r.Unit
					}
					a.show("r" + id + ".0")
				}, nil
			})
		})
		return
	}
	a.answered(f, it, s, res)
	f.mark("r" + id)
	switch {
	case res.Unknown:
		f.verdict("No answer given")
	case res.Correct != nil && *res.Correct:
		f.verdict("Right")
	default:
		f.verdict("Not right")
	}
	f.part("About this answer", res.Note, false)
	if work == "" {
		work = res.Solution
	}
	f.part("Working", work, false)
	if predict {
		f.gap(20)
		f.small("The book's answer follows.")
	}
}

func (v *reader) finish() {
	a := v.a
	secs := a.active.Seconds()
	a.work("Marking as read…", func() (func(), error) {
		u, err := call[unit](a.api, "POST", fmt.Sprintf("/api/reader/units/%d/done", v.u.ID), map[string]any{"seconds": math.Round(secs)})
		if err != nil {
			return nil, err
		}
		return func() {
			if u.Next != nil {
				a.read(*u.Next, true)
				return
			}
			v.u, v.ended = u, true
			a.show("end.0")
		}, nil
	})
}

// ---------- Practice ----------

type practice struct {
	a      *app
	p      *practiceNext
	s      *answering
	res    *result
	scored *float64
	card   *cardResult
	rating int
	vote   string
	in     string
	chat   *chatView // about this question
}

func (v *practice) title() string {
	if n := v.p.Counts.waiting(); n > 0 {
		return "Practice · " + itoa(n) + " left"
	}
	return "Practice"
}

func (a *app) practise() {
	a.scope = scope{}
	a.next(false)
}

func (a *app) next(replace bool) {
	a.open("Next question…", replace, func() (view, error) {
		p, err := call[practiceNext](a.api, "GET", "/api/practice/next"+a.scope.query, nil)
		if err != nil {
			return nil, err
		}
		v := &practice{a: a, p: p, s: newAnswering()}
		if p.Next != nil && p.Next.Card != nil {
			v.s.order = choiceOrder(p.Next.Card.Prompt.Choices)
		}
		return v, nil
	})
}

func (v *practice) build(f *flow) {
	a, n := v.a, v.p.Next
	if n == nil || n.Item == nil && n.Card == nil {
		f.say("Nothing to practise right now", style{fam: 's', b: true, size: 56}, false)
		f.gap(30)
		f.buttons([]button{{label: "Look again", do: func() { a.next(true) }}, {label: "What to practise", do: a.chooseScope}}, false)
		return
	}
	f.mark("q")
	if n.Card != nil {
		v.buildCard(f, n.Card)
		return
	}
	it := n.Item
	if it.Title != "" {
		f.say(it.Title, style{fam: 's', b: true, size: f.size * 12 / 10}, false)
		f.gap(20)
	}
	a.prompt(f, it)
	if v.res == nil {
		a.ask(f, it, v.s, func(body map[string]any, label string) {
			if n.Context != "" {
				body["context"] = n.Context
			}
			a.work(label, func() (func(), error) {
				r, err := call[result](a.api, "POST", fmt.Sprintf("/api/items/%d/answer", it.ID), body)
				if err != nil {
					return nil, err
				}
				w := *v
				w.res = r
				a.lay(&w)
				return func() { v.res = r; a.show("res.0") }, nil
			})
		})
		return
	}
	a.answered(f, it, v.s, v.res)
	f.mark("res")
	a.graded(f, it, v.res, v.scored, func(x float64) {
		a.work("Saving…", func() (func(), error) {
			_, err := call[any](a.api, "POST", fmt.Sprintf("/api/attempts/%d/spot-check", v.res.AttemptID), map[string]any{"agree": false, "score": x})
			return func() { v.scored = &x }, err
		})
	})
	if n.Node != "" {
		f.gap(24)
		f.small("Concept: " + n.Node)
	}
	f.gap(40)
	b := button{label: "Next question", primary: true, do: func() { a.next(true) }}
	if v.res.Pending && v.scored == nil {
		b.do = nil
	}
	f.buttons([]button{b}, false)
}

func (v *practice) settle(label, path string, body map[string]any) {
	a := v.a
	a.work(label, func() (func(), error) {
		r, err := call[cardResult](a.api, "POST", path, body)
		if err != nil {
			return nil, err
		}
		w := *v
		w.card = r
		a.lay(&w)
		return func() {
			v.card, v.rating, v.vote, v.in = r, r.Rating, r.Verdict, r.Schedule.In
			a.show("res.0")
		}, nil
	})
}

func (v *practice) buildCard(f *flow, c *card) {
	a, s, r := v.a, v.s, v.card
	p := &c.Prompt
	auto := autoGraded[p.Type]
	if d := strings.Split(c.Deck.Name, "::"); c.Deck.Name != "" {
		f.small(d[len(d)-1])
		f.gap(24)
	}
	a.cardFace(f, c, r)
	var response any
	switch p.Type {
	case "choice":
		right := -1
		if r != nil {
			if x, ok := r.Answer.Answer.(float64); ok {
				right = int(x)
			}
		}
		for drawn, k := range s.order {
			on := s.choice != nil && *s.choice == k
			state := ""
			switch {
			case r != nil && k == right:
				state = "right"
			case r != nil && on:
				state = "wrong"
			case r != nil:
				state = "dim"
			case on:
				state = "on"
			}
			var do func()
			if r == nil {
				do = func() { s.choice = &k; a.render() }
			}
			a.option(f, letters[drawn%len(letters):drawn%len(letters)+1], p.Choices[k], p.HTML, state, do)
		}
		if s.choice != nil {
			response = map[string]any{"choice": *s.choice}
		}
	case "truefalse":
		var bs []button
		for _, x := range []bool{true, false} {
			b := button{label: map[bool]string{true: "True", false: "False"}[x], on: s.tf != nil && *s.tf == x}
			if r == nil {
				b.do = func() { s.tf = &x; a.render() }
			} else if ans, _ := r.Answer.Answer.(bool); ans == x {
				b.label, b.on = "✓ "+b.label, true
			} else {
				if b.on {
					b.label = "✗ " + b.label
				}
				b.on = false
			}
			bs = append(bs, b)
		}
		f.buttons(bs, true)
		if s.tf != nil {
			response = map[string]any{"value": *s.tf}
		}
	case "calculation", "short_answer":
		if r != nil {
			f.label("Your answer")
			f.say(strings.TrimSpace(s.field.text+" "+p.Unit), style{fam: 'u', size: 42}, false)
			if p.Type == "calculation" && v.vote != "correct" {
				t := strings.TrimSpace(fmt.Sprint(r.Answer.Answer))
				if !strings.HasPrefix(t, "$") {
					t = "$" + t + "$"
				}
				f.part("Answer", t+" "+r.Answer.Unit, false)
			}
			break
		}
		s.field.hint, s.field.mode, s.field.tall = "Your answer", "text", true
		if p.Type == "calculation" {
			s.field.mode, s.field.tall = "number", false
		}
		a.fieldRow(f, &s.field)
		if p.Unit != "" {
			f.gap(10)
			f.small(p.Unit)
		}
		if t := strings.TrimSpace(s.field.text); t != "" {
			response = map[string]any{"text": t}
		}
	}
	if r == nil {
		f.mark("sure")
		if !auto {
			f.buttons([]button{{label: "Show answer", primary: true, do: func() {
				v.settle("Loading…", fmt.Sprintf("/api/cards/%d/reveal", c.ID), map[string]any{"version": c.Version, "duration_ms": s.ms()})
			}}}, false)
			return
		}
		a.sureness(f, s)
		f.gap(36)
		b := button{label: "Check", primary: true}
		if response != nil && s.sure > 0 {
			b.do = func() {
				v.settle("Checking…", fmt.Sprintf("/api/cards/%d/answer", c.ID), map[string]any{"response": response, "confidence": s.sure, "version": c.Version, "duration_ms": s.ms()})
			}
		}
		bs := []button{b}
		switch p.Type {
		case "calculation":
			bs = append(bs, a.calcButton(c.BookID, "full", &s.field)...)
		case "short_answer":
			bs = append(bs, a.calcButton(c.BookID, "full", nil)...)
		}
		f.buttons(bs, false)
		return
	}

	f.mark("res")
	if auto && !r.Pending {
		f.verdict(verdictNames[v.vote])
	} else if auto {
		f.gap(20)
		f.small("The grader could not mark this answer. Rate it yourself.")
	}
	if p.Type == "short_answer" {
		if g := r.Grade; g != nil {
			f.part("Feedback", g.Feedback, false)
		}
		if t, ok := r.Answer.Answer.(string); ok {
			f.part("Model answer", t, p.HTML)
		}
		if g := r.Grade; g != nil {
			f.rubric(g.Points, g.WrongClaims)
		} else {
			f.part("A full answer covers", r.Answer.Rubric, p.HTML)
		}
		if !r.Pending {
			f.gap(30)
			f.label("Not what you would say?")
			var bs []button
			for _, k := range []string{"correct", "partial", "incorrect"} {
				bs = append(bs, button{label: verdictNames[k], on: v.vote == k, do: func() {
					if v.vote == k {
						return
					}
					a.work("Saving…", func() (func(), error) {
						x, err := call[cardResult](a.api, "POST", fmt.Sprintf("/api/cards/reviews/%d/rate", r.ReviewID), map[string]any{"verdict": k})
						if err != nil {
							return nil, err
						}
						return func() { v.vote, v.rating, v.in = x.Verdict, x.Rating, x.Schedule.In }, nil
					})
				}})
			}
			f.buttons(bs, true)
		}
	}
	if r.Answer.Explanation != "" {
		f.gap(30)
		f.md(r.Answer.Explanation, mdOpts{html: p.HTML})
	}
	f.gap(40)
	mine := r.Pending || !auto // the learner's to rate
	if mine {
		f.label("How well did you know it?")
	} else {
		t := "Rated " + ratingNames[max(0, min(4, v.rating))]
		if v.in != "" {
			t += " · back in " + v.in
		}
		f.label(t)
	}
	var bs []button
	for k := 1; k <= 4; k++ {
		bs = append(bs, button{label: ratingNames[k], sub: r.Previews[itoa(k)], on: !mine && v.rating == k, do: func() {
			if k == v.rating && !r.Pending {
				a.next(true)
				return
			}
			a.work("Saving…", func() (func(), error) {
				_, err := call[any](a.api, "POST", fmt.Sprintf("/api/cards/reviews/%d/rate", r.ReviewID), map[string]any{"rating": k})
				return func() { a.next(true) }, err
			})
		}})
	}
	f.buttons(bs, true)
	if !mine {
		f.gap(24)
		f.buttons([]button{{label: "Next question", primary: true, do: func() { a.next(true) }}}, false)
	}
}
