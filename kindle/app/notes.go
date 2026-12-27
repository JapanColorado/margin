package main

import (
	"fmt"
	"image"
	"log"
	"strings"
	"time"
)

// Choosing a passage in the Reader (hold a word, then drag), what may be done with it, and notes. A highlight is a
// note with nothing written in it.

const holdTime = 450 * time.Millisecond

type selection struct {
	a, b wordKey
	from wordKey    // the word first held
	fig  *figureRef // a figure instead
	drag bool       // the finger is still down
}

type placedWord struct {
	w *word
	r image.Rectangle
}
type placedFigure struct {
	f *figureRef
	r image.Rectangle
}

func (k wordKey) before(l wordKey) bool { return k.block < l.block || k.block == l.block && k.n < l.n }

func (s *selection) holds(w *word) bool {
	return s != nil && s.fig == nil && !w.key().before(s.a) && !s.b.before(w.key())
}

// nearest is the word a finger is on, or beside.
func (a *app) nearest(p image.Point) *placedWord {
	var best *placedWord
	far := 1 << 30
	for i := range a.placed {
		r := a.placed[i].r
		dx, dy := max(r.Min.X-p.X, p.X-r.Max.X, 0), max(r.Min.Y-p.Y, p.Y-r.Max.Y, 0)
		if d := dx + 8*dy; d < far {
			best, far = &a.placed[i], d
		}
	}
	return best
}

func (a *app) hold(p image.Point) {
	if _, ok := a.top().(*reader); !ok || a.busy != "" || a.focus != nil || a.menu != nil || a.asking != nil || a.fault != "" {
		return
	}
	if n := a.nearest(p); n != nil && p.In(n.r.Inset(-30)) {
		a.held = true
		k := n.w.key()
		a.sel = &selection{a: k, b: k, from: k, drag: true}
		a.paint()
		return
	}
	for _, f := range a.figs {
		if p.In(f.r) {
			a.held = true
			a.sel = &selection{fig: f.f}
			a.paint()
			return
		}
	}
}

// drag carries the end of the selection to the word under the finger; the word first held stays in it.
func (a *app) drag(p image.Point) {
	n := a.nearest(p)
	if n == nil {
		return
	}
	s := a.sel
	x, y := s.from, n.w.key()
	if y.before(x) {
		x, y = y, x
	}
	if x != s.a || y != s.b {
		s.a, s.b = x, y
		a.paint()
	}
}

// choose moves the nearer end of a finished selection to the word tapped.
func (a *app) choose(p image.Point) bool {
	n := a.nearest(p)
	if n == nil || !p.In(n.r.Inset(-10)) || a.sel.fig != nil {
		return false
	}
	switch k := n.w.key(); {
	case k.before(a.sel.a):
		a.sel.a = k
	default:
		a.sel.b = k
	}
	a.paint()
	return true
}

// shade marks what is chosen, highlighted or asked about, under the words, and returns what a tap on it opens.
func (a *app) shade(c *canvas) []hit {
	v, ok := a.top().(*reader)
	if !ok {
		return nil
	}
	var hits []hit
	const (
		plain = iota
		asked
		highlighted
		noted
		chosen
	)
	look := func(w *word) (int, func()) {
		if a.sel.holds(w) {
			return chosen, nil
		}
		for i := range v.marks.Notes {
			if n := &v.marks.Notes[i]; n.holds(w) {
				if n.Body != "" {
					return noted, func() { a.note(v, n) }
				}
				return highlighted, func() { a.note(v, n) }
			}
		}
		for i := range v.marks.Passages {
			if m := &v.marks.Passages[i]; m.holds(w) {
				return asked, func() { a.openChat(m.ChatID, v.u.ID) }
			}
		}
		return plain, nil
	}
	for i, p := range a.placed {
		kind, do := look(p.w)
		if kind == plain {
			continue
		}
		r := p.r
		if i+1 < len(a.placed) { // over the space to the next word, when that is marked too
			if n := a.placed[i+1]; n.r.Min.Y == r.Min.Y && n.w.block == p.w.block && n.r.Min.X >= r.Max.X {
				if k, _ := look(n.w); k == kind {
					r.Max.X = n.r.Min.X
				}
			}
		}
		foot := r.Max.Y - r.Dy()/8
		switch kind {
		case asked:
			for x := r.Min.X; x < r.Max.X; x += 14 {
				c.fill(x, foot, min(7, r.Max.X-x), 4, dark)
			}
		case highlighted:
			c.fill(r.Min.X, r.Min.Y+4, r.Dx(), r.Dy()-8, light)
		case noted:
			c.fill(r.Min.X, r.Min.Y+4, r.Dx(), r.Dy()-8, light)
			c.fill(r.Min.X, foot, r.Dx(), 5, black)
		case chosen:
			c.fill(r.Min.X, r.Min.Y, r.Dx(), r.Dy(), mid)
		}
		if do != nil {
			hits = append(hits, hit{r, tap(do), "mark"})
		}
	}
	return hits
}

// chosen is the selection as it is sent to the server.
func (a *app) chosen(v *reader) (passageIn, bool) {
	if f := a.sel.fig; f != nil {
		return passageIn{Kind: "figure", UnitID: f.unit, Block: &f.block, label: f.label}, true
	}
	var ws []*word
	first, last := -1, -1
	for _, p := range a.pages {
		for i := range p.rows {
			for k := range p.rows[i].words {
				w := &p.rows[i].words[k]
				if a.sel.holds(w) {
					if first < 0 {
						first = len(ws)
					}
					last = len(ws)
				}
				ws = append(ws, w)
			}
		}
	}
	if first < 0 {
		return passageIn{}, false
	}
	p := passageIn{Kind: "text", UnitID: v.u.ID}
	p.Quote, p.Before, p.After = passage(ws, first, last)
	if n := ws[first].page; n > 0 {
		p.Page = &n
	}
	p.label = p.Quote
	return p, true
}

// selectionBar is what may be done with what is chosen, at whichever end of the page it leaves free.
func (a *app) selectionBar() {
	v, ok := a.top().(*reader)
	if !ok {
		return
	}
	with := func(do func(p passageIn)) func() {
		return func() {
			p, ok := a.chosen(v)
			if a.sel = nil; ok {
				do(p)
			}
			a.render()
		}
	}
	bs := []button{{label: "Ask Claude", do: with(func(p passageIn) { a.askAbout(v, p) })}, {label: "Cancel", do: func() { a.sel = nil; a.render() }}}
	if a.sel.fig == nil {
		bs = append([]button{
			{label: "Highlight", primary: true, do: with(func(p passageIn) { a.saveNote(v, p, "", nil) })},
			{label: "Note", do: with(func(p passageIn) {
				a.push(&noteView{a: a, r: v, p: &p, field: field{mode: "text", tall: true, hint: "Your note"}})
			})},
		}, bs...)
	}
	f := a.kit.flow(a.width() - 80)
	f.buttons(bs, true)
	const h = buttonH + 80
	y := a.c.Rect.Dy() - h - footH - 20
	for _, p := range a.placed {
		if a.sel.holds(p.w) && p.r.Max.Y > y-20 {
			y = headH + 20
			break
		}
	}
	a.hits = append(a.box(f, marginX, y, 40), a.hits...)
}

// push puts a screen that needs nothing fetched on top.
func (a *app) push(v view) {
	a.stack = append(a.stack, v)
	a.turns = clearEvery
	if o, ok := v.(hasOpened); ok {
		o.opened()
	}
	a.render()
}

// saveNote keeps a passage with what was written about it.
func (a *app) saveNote(v *reader, p passageIn, body string, then func()) {
	a.work("Saving…", func() (func(), error) {
		n, err := call[note](a.api, "POST", "/api/notes", struct {
			passageIn
			Body string `json:"body"`
		}{p, body})
		if err != nil {
			return nil, err
		}
		return func() {
			v.marks.Notes = append(v.marks.Notes, *n)
			if n.StartBlock == nil {
				a.fault, a.retry = "Saved in the book's notes. Its place in the text was not found, so it is not marked here.", nil
			}
			if then != nil {
				then()
			}
		}, nil
	})
}

func (v *reader) resumed() {
	a := v.a
	if !a.marksStale {
		return
	}
	a.marksStale = false
	a.beside(func() func() {
		m, err := call[unitMarks](a.api, "GET", fmt.Sprintf("/api/reader/units/%d/marks", v.u.ID), nil)
		if err != nil {
			log.Printf("marks: %v", err)
			return nil
		}
		return func() {
			v.marks = *m
			if a.top() == v && a.busy == "" {
				a.render()
			}
		}
	})
}

// ---------- one note ----------

type noteView struct {
	a     *app
	r     *reader    // the section it is in; nil when opened from the list
	n     *note      // nil: not saved yet
	p     *passageIn // what a new one is about
	field field
}

func (a *app) note(r *reader, n *note) {
	m := *n
	a.push(&noteView{a: a, r: r, n: &m, field: field{mode: "text", tall: true, hint: "Your note", text: n.Body}})
}

func (v *noteView) title() string { return "Note" }

func (v *noteView) changed() bool {
	old := ""
	if v.n != nil {
		old = v.n.Body
	}
	return strings.TrimSpace(v.field.text) != strings.TrimSpace(old)
}

func (v *noteView) leaving() bool {
	if !v.changed() {
		return false
	}
	a := v.a
	a.focus = nil
	a.asking = &dialog{"Keep what you wrote?", []button{{label: "Save", primary: true, do: v.save}, {label: "Discard", do: a.leave}}}
	a.render()
	return true
}

func (v *noteView) save() {
	a, body := v.a, strings.TrimSpace(v.field.text)
	if v.n == nil {
		a.saveNote(v.r, *v.p, body, a.leaveQuietly)
		return
	}
	a.work("Saving…", func() (func(), error) {
		n, err := call[note](a.api, "PATCH", "/api/notes/"+itoa(v.n.ID), map[string]any{"body": body})
		return func() { v.replace(n); a.leaveQuietly() }, err
	})
}

// leaveQuietly is leave, keeping what the screen underneath is to be told.
func (a *app) leaveQuietly() {
	fault := a.fault
	a.leave()
	a.fault = fault
}

// replace puts the note as it is now (nil: gone) where it is shown.
func (v *noteView) replace(n *note) {
	if v.r == nil {
		v.a.marksStale = true
		return
	}
	var out []note
	for _, o := range v.r.marks.Notes {
		if o.ID != v.n.ID {
			out = append(out, o)
		} else if n != nil {
			out = append(out, *n)
		}
	}
	v.r.marks.Notes = out
}

func (v *noteView) remove() {
	a := v.a
	do := func() {
		a.work("Deleting…", func() (func(), error) {
			_, err := call[any](a.api, "DELETE", "/api/notes/"+itoa(v.n.ID), nil)
			return func() { v.replace(nil); a.leave() }, err
		})
	}
	if v.n.Body == "" {
		do()
		return
	}
	a.confirm("Delete this note?", "Delete", do)
}

func (v *noteView) build(f *flow) {
	a := v.a
	quote := ""
	var at *int
	if v.n != nil {
		quote, at = v.n.Quote, v.n.Page
	} else {
		quote, at = v.p.Quote, v.p.Page
	}
	f.mark("quote")
	f.quote(quote, at)
	f.gap(40)
	a.fieldRow(f, &v.field)
	f.mark("do")
	f.gap(30)
	save := button{label: "Save", primary: true}
	if v.changed() {
		save.do = v.save
	}
	bs := []button{save}
	if v.n != nil {
		label := "Delete"
		if v.n.Body == "" {
			label = "Remove highlight"
		}
		bs = append(bs, button{label: label, do: v.remove})
		if v.r != nil {
			n := v.n
			bs = append(bs, button{label: "Ask Claude", do: func() {
				a.askAbout(v.r, passageIn{Kind: "text", UnitID: v.r.u.ID, Quote: n.Quote, Page: n.Page, label: n.Quote})
			}})
		} else if n := v.n; n.Unit != nil && n.StartBlock != nil {
			bs = append(bs, button{label: "Open in the book", do: func() { a.readAt(*n.Unit, *n.StartBlock) }})
		}
	}
	f.buttons(bs, false)
}

// quote sets a passage of a book, cut where it is long, with its page.
func (f *flow) quote(s string, at *int) {
	if r := []rune(s); len(r) > 420 {
		cut := string(r[:400])
		if strings.Count(cut, "$")%2 == 1 { // not in the middle of a formula
			cut = cut[:strings.LastIndex(cut, "$")]
		}
		s = cut + "…"
	}
	f.box("", 10, 40, 0, 0, nil, func(in *flow) {
		in.md(s, mdOpts{size: f.size * 9 / 10})
		if at != nil {
			in.gap(8)
			in.small("p. " + itoa(*at))
		}
	}, func(c *canvas, x, y, h int) { c.fill(x+6, y, 6, h, mid) })
}

// ---------- a book's notes ----------

type notesView struct {
	a  *app
	id int
	b  *bookNotes
}

func (v *notesView) title() string { return "Notes" }

func (a *app) notes(book int) {
	a.open("Opening the notes…", false, func() (view, error) {
		b, err := call[bookNotes](a.api, "GET", fmt.Sprintf("/api/books/%d/notes", book), nil)
		return &notesView{a, book, b}, err
	})
}

func (v *notesView) resumed() {
	a := v.a
	a.work("Loading…", func() (func(), error) {
		b, err := call[bookNotes](a.api, "GET", fmt.Sprintf("/api/books/%d/notes", v.id), nil)
		return func() { v.b = b }, err
	})
}

func (v *notesView) build(f *flow) {
	if len(v.b.Notes)+len(v.b.Unplaced) == 0 {
		f.small("No notes yet. In a section, hold a word and drag to choose a passage.")
		return
	}
	where := ""
	list := func(ns []note) {
		for i := range ns {
			n := &ns[i]
			f.mark("n" + itoa(n.ID))
			if n.Where != where {
				where = n.Where
				f.gap(40)
				f.label(where)
			}
			f.box("note", 20, 0, 3, mid, func() { v.a.note(nil, n) }, func(in *flow) {
				in.quote(n.Quote, n.Page)
				if n.Body != "" {
					in.gap(16)
					in.md(n.Body, mdOpts{size: f.size * 9 / 10})
				}
			}, nil)
			f.gap(20)
		}
	}
	list(v.b.Notes)
	if len(v.b.Unplaced) > 0 {
		f.mark("un")
		f.gap(40)
		where = ""
		f.label("Not found in the text")
		list(v.b.Unplaced)
	}
}
