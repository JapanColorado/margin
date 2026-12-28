package main

import (
	"errors"
	"image"
	"log"
	"strings"
	"sync"
	"time"
)

// The app: a stack of screens, each a list of rows cut into pages, and one loop that turns taps into page turns and
// calls. Whatever waits (the network, a first layout) runs beside the loop and hands its result back to it.

type view interface {
	title() string
	build(f *flow)
}

// What a screen may also do.
type (
	hasMenu    interface{ menu() []button } // the head's ••• opens these
	hasOpened  interface{ opened() }        // it has just been put on top
	hasResumed interface{ resumed() }       // what was on top of it is gone
	hasClosed  interface{ closed() }        // it is off the stack
	hasLeaving interface{ leaving() bool }  // Back was tapped; true: it sees to that itself
)

const (
	headH   = 124
	footH   = 84
	marginX = 110
	padY    = 34
	// A page turn on e-ink leaves a faint ghost of the page before; the whole screen is cleared every so many.
	clearEvery = 8
)

type app struct {
	scr   screen
	c     *canvas
	kit   *kit
	api   *client
	conf  config
	save  func(config)
	stack []view
	at    map[view]string // the first row of the page each screen is on
	pages []page
	n     int // the page shown
	focus *field
	kb    keyboard
	hits  []hit // in the canvas's coordinates, the topmost first
	busy  string
	fault string
	retry func()
	todo  chan func()
	down  *event
	turns int
	done  bool
	// Reading time: the gaps between taps, each at most three minutes.
	lastTap time.Time
	active  time.Duration
	levels  []float64

	running    int   // calls whose answer is awaited without a banner
	held       bool  // the press became a hold
	last       event // where the finger is
	sel        *selection
	menu       []button
	asking     *dialog
	placed     []placedWord // the book's words on the page shown, in the canvas's coordinates
	figs       []placedFigure
	chat       *chatView // the Reader's, which the next passage asked about joins
	marksStale bool      // notes or chats changed since the Reader read its marks
	scope      scope
	calcs      map[int]*calcBook
	degrees    bool
}

type dialog struct {
	text string
	bs   []button
}

// confirm puts a question over the page, with a way out.
func (a *app) confirm(text, yes string, do func()) {
	a.asking = &dialog{text, []button{{label: yes, primary: true, do: do}, {label: "Cancel", do: func() {}}}}
	a.paint()
}

// beside runs fn beside the loop with nothing on screen to say so, and hands back what it returns.
func (a *app) beside(fn func() func()) {
	a.running++
	go func() {
		then := fn()
		a.todo <- func() {
			a.running--
			if then != nil {
				then()
			}
		}
	}()
}

func newApp(scr screen, k *kit, api *client, conf config) *app {
	w, h := scr.size()
	a := &app{scr: scr, c: newCanvas(w, h), kit: k, api: api, conf: conf, at: map[view]string{}, todo: make(chan func(), 64), lastTap: time.Now(), calcs: map[int]*calcBook{}}
	k.size = conf.Size
	pics := &sync.Map{}
	k.image = func(path string) *image.Gray {
		if v, ok := pics.Load(path); ok {
			return v.(*image.Gray)
		}
		img, err := api.picture(path)
		if err != nil {
			log.Printf("picture: %v", err)
			img = nil
		} else if img.Rect.Dx() > 1800 || img.Rect.Dy() > 2200 {
			img = fit(img, 1800, 2200)
		}
		pics.Store(path, img)
		return img
	}
	return a
}

func (a *app) top() view {
	if len(a.stack) == 0 {
		return nil
	}
	return a.stack[len(a.stack)-1]
}

func (a *app) width() int { return a.c.Rect.Dx() - 2*marginX }

// lay builds a screen's rows; run first beside the loop, it leaves every formula and picture ready.
func (a *app) lay(v view) []row {
	f := a.kit.flow(a.width())
	f.mark("top")
	v.build(f)
	return f.rows
}

// work runs fn beside the loop, with label on screen, and then hands back what it returns. Taps wait, but Back works.
func (a *app) work(label string, fn func() (func(), error)) {
	a.busy, a.fault, a.focus, a.sel, a.menu, a.asking = label, "", nil, nil, nil, nil
	origin := a.top()
	a.render()
	go func() {
		then, err := fn()
		a.todo <- func() {
			if a.top() != origin {
				return // left meanwhile
			}
			a.busy = ""
			if err != nil {
				a.failed(err, func() { a.work(label, fn) })
				return
			}
			if then != nil {
				then()
			}
			a.render()
		}
	}()
}

func (a *app) failed(err error, again func()) {
	if errors.Is(err, errSignedOut) {
		a.api.signOut()
		a.stack = []view{newSignIn(a)}
		a.render()
		return
	}
	a.fault, a.retry = err.Error(), again
	a.render()
}

// open fetches a screen and shows it: on top of this one, or in its place.
func (a *app) open(label string, replace bool, fn func() (view, error)) {
	a.work(label, func() (func(), error) {
		v, err := fn()
		if err != nil {
			return nil, err
		}
		from := time.Now()
		a.lay(v)
		if d := time.Since(from); d > time.Second {
			log.Printf("first layout of %T: %v", v, d.Round(time.Millisecond))
		}
		return func() {
			if replace {
				a.pop()
			}
			a.stack = append(a.stack, v)
			a.active, a.lastTap = 0, time.Now()
			a.turns = clearEvery // a new screen starts clean
			if o, ok := v.(hasOpened); ok {
				o.opened()
			}
		}, nil
	})
}

func (a *app) pop() {
	if v := a.top(); v != nil {
		delete(a.at, v)
		a.stack = a.stack[:len(a.stack)-1]
		if c, ok := v.(hasClosed); ok {
			c.closed()
		}
	}
}

func (a *app) back() {
	if l, ok := a.top().(hasLeaving); ok && a.busy == "" && l.leaving() {
		return
	}
	a.leave()
}

// leave goes back whatever the screen holds.
func (a *app) leave() {
	a.busy, a.fault, a.focus, a.sel, a.menu, a.asking = "", "", nil, nil, nil, nil
	if len(a.stack) > 1 {
		a.pop()
	}
	a.turns = clearEvery
	if r, ok := a.top().(hasResumed); ok {
		r.resumed()
	}
	a.render()
}

// edit opens the keyboard on a field.
func (a *app) edit(t *field) {
	a.focus = t
	t.cur = len([]rune(t.text))
	a.kb.layer = map[string]string{"number": "number", "email": "email", "code": "code"}[t.mode]
	if a.kb.layer == "" {
		a.kb.layer = "abc"
	}
	a.render()
}

// show goes to the page that holds a row.
func (a *app) show(id string) { a.at[a.top()] = id }

func find(pages []page, id string) int {
	prefix := ""
	if i := strings.LastIndex(id, "."); i >= 0 {
		prefix = id[:i+1]
	}
	near := -1
	for n, p := range pages {
		for _, r := range p.rows {
			if r.id == id {
				return n
			}
			if near < 0 && prefix != "" && strings.HasPrefix(r.id, prefix) {
				near = n
			}
		}
	}
	return near
}

func (a *app) render() {
	v := a.top()
	if v == nil {
		return
	}
	from := time.Now()
	h := a.c.Rect.Dy()
	bodyH := h - headH - footH - 2*padY
	if a.focus != nil {
		bodyH = h - headH - a.kb.covers(a.focus) - 2*padY
	}
	a.pages = paginate(a.lay(v), bodyH)
	a.n = max(0, find(a.pages, a.at[v]))
	if a.focus != nil && a.focus.panel == nil {
		for n, p := range a.pages {
			for _, r := range p.rows {
				if r.id == "field.0" {
					a.n = n
				}
			}
		}
	}
	laid := time.Now()
	a.paint()
	if d := time.Since(from); d > 250*time.Millisecond {
		log.Printf("a slow page (%T): layout %v, drawing and sending %v", v, laid.Sub(from).Round(time.Millisecond), time.Since(laid).Round(time.Millisecond))
	}
}

// paint draws the pages as they were last laid out, with whatever lies over them.
func (a *app) paint() {
	v := a.top()
	if v == nil || len(a.pages) == 0 {
		return
	}
	a.hits, a.placed, a.figs = nil, nil, nil
	w, h := a.c.Rect.Dx(), a.c.Rect.Dy()
	bodyTop := headH + padY
	c := a.c
	c.fill(0, 0, w, h, white)

	// ---- the page
	y := bodyTop
	for i := range a.pages[a.n].rows {
		r := &a.pages[a.n].rows[i]
		for k := range r.words {
			a.placed = append(a.placed, placedWord{&r.words[k], r.words[k].r.Add(image.Pt(marginX, y))})
		}
		if r.fig != nil {
			a.figs = append(a.figs, placedFigure{r.fig, image.Rect(marginX, y, w-marginX, y+r.h)})
		}
		y += r.h
	}
	marked := a.shade(c)
	y = bodyTop
	pageNo := 0
	for _, r := range a.pages[a.n].rows {
		if r.draw != nil {
			r.draw(c, marginX, y)
		}
		for i := len(r.hits) - 1; i >= 0; i-- {
			t := r.hits[i]
			at := t.r.Add(image.Pt(marginX, y))
			a.hits = append(a.hits, hit{at, t.do, t.name})
		}
		if r.page > 0 && pageNo == 0 {
			pageNo = r.page
		}
		y += r.h
	}

	a.hits = append(a.hits, marked...)
	if a.sel != nil { // taps on the page choose words now
		a.hits = nil
	}

	// ---- the head
	bar := style{fam: 'u', size: 38}
	left, right := 0, w
	if len(a.stack) > 1 {
		a.fonts().text(c, style{fam: 'u', size: 42}, "‹ Back", 50, 78, black)
		left = 230
		a.hits = append([]hit{{image.Rect(0, 0, left, headH), tap(a.back), "back"}}, a.hits...)
	} else {
		a.fonts().text(c, style{fam: 'u', size: 42}, "✕ Close", 50, 78, black)
		left = 260
		a.hits = append([]hit{{image.Rect(0, 0, left, headH), tap(func() { a.done = true }), "close"}}, a.hits...)
	}
	for i, s := range []string{"A+", "A−"} {
		x := w - 150*(i+1) + 20
		a.fonts().text(c, style{fam: 'u', size: 44 - 8*i}, s, x+30, 78, black)
		by := 4 - 8*i
		a.hits = append([]hit{{image.Rect(x, 0, x+140, headH), tap(func() { a.resize(by) }), s}}, a.hits...)
		right = x
	}
	if m, ok := v.(hasMenu); ok {
		right -= 150
		for i := 0; i < 3; i++ {
			c.fill(right+46+i*26, 58, 12, 12, black)
		}
		a.hits = append([]hit{{image.Rect(right, 0, right+150, headH), tap(func() { a.menu = m.menu(); a.paint() }), "menu"}}, a.hits...)
	}
	t := a.fonts().clip(bar, v.title(), right-left-40)
	a.fonts().text(c, bar, t, left+(right-left-a.fonts().width(bar, t))/2, 76, dark)
	c.fill(0, headH-3, w, 3, mid)

	// ---- the foot, or the keyboard
	if a.focus != nil {
		t := a.focus
		a.hits = append(a.kb.draw(a.fonts(), c, t, a.render, func() {
			a.focus = nil
			if t.enter != nil {
				t.enter()
			}
			a.render()
		}), a.hits...)
		if t.panel != nil {
			a.hits = append(a.panel(t), a.hits...)
		}
	} else {
		foot := itoa(a.n+1) + " of " + itoa(len(a.pages))
		if len(a.pages) > 1 {
			a.fonts().text(c, bar, foot, w-marginX-a.fonts().width(bar, foot), h-34, dark)
		}
		if pageNo > 0 {
			a.fonts().text(c, bar, "p. "+itoa(pageNo), marginX, h-34, dark)
		}
	}
	if a.sel != nil && !a.sel.drag && a.busy == "" && a.fault == "" {
		a.selectionBar()
	}
	switch {
	case a.asking != nil:
		a.hits = nil
		a.banner(a.asking.text, a.once(a.asking.bs))
	case a.menu != nil:
		f := a.kit.flow(700)
		for i, b := range a.once(a.menu) {
			if i > 0 {
				f.gap(16)
			}
			f.buttons([]button{b}, true)
		}
		a.hits = a.box(f, w-700-2*40-60, headH-3, 40)
	case a.busy != "":
		a.banner(a.busy, nil)
	case a.fault != "":
		bs := []button{{label: "Close", do: func() { a.fault = ""; a.render() }}}
		if a.retry != nil {
			bs = append([]button{{label: "Try again", primary: true, do: a.retry}}, bs...)
		}
		a.banner(a.fault, bs)
	}
	if a.turns >= clearEvery {
		a.turns = 0
		a.scr.redraw()
	}
	a.scr.show(c)
}

// once makes each button put away what it stands in before it does its work.
func (a *app) once(bs []button) []button {
	out := make([]button, len(bs))
	for i, b := range bs {
		out[i] = b
		if b.do != nil {
			out[i].do = func() {
				a.menu, a.asking = nil, nil
				b.do()
				if a.menu == nil && a.asking == nil {
					a.render()
				}
			}
		}
	}
	return out
}

// box draws rows in a frame at a place of the page and returns what taps on them do.
func (a *app) box(f *flow, x, y, pad int) []hit {
	h := 2 * pad
	for _, r := range f.rows {
		h += r.h
	}
	a.c.fill(x-8, y-8, f.w+2*pad+16, h+16, white)
	a.c.frame(x, y, f.w+2*pad, h, 6, black)
	return a.place(f, x+pad, y+pad)
}

func (a *app) place(f *flow, x, y int) []hit {
	var hits []hit
	for _, r := range f.rows {
		if r.draw != nil {
			r.draw(a.c, x, y)
		}
		for _, t := range r.hits {
			hits = append(hits, hit{t.r.Add(image.Pt(x, y)), t.do, t.name})
		}
		y += r.h
	}
	return hits
}

// panel sets what stands above the keys of a field that has one.
func (a *app) panel(t *field) []hit {
	top := a.c.Rect.Dy() - a.kb.covers(t)
	a.c.fill(0, top, a.c.Rect.Dx(), panelH, white)
	a.c.fill(0, top, a.c.Rect.Dx(), 6, black)
	f := a.kit.flow(a.width())
	t.panel(f)
	return a.place(f, marginX, top+20)
}

// banner is a box over the page's foot: what is being waited for, or what went wrong.
func (a *app) banner(s string, bs []button) {
	f := a.kit.flow(a.width() - 80)
	f.say(s, style{fam: 'u', size: 42}, true)
	if bs != nil {
		f.gap(30)
		f.buttons(bs, true)
	}
	h := 80
	for _, r := range f.rows {
		h += r.h
	}
	if hits := a.box(f, marginX, a.c.Rect.Dy()-h-footH-20, 40); bs != nil {
		a.hits = append(hits, a.hits...)
	}
}

func (a *app) fonts() *fontSet { return a.kit.fonts }

func (a *app) resize(by int) {
	n := max(36, min(76, a.kit.size+by))
	if n == a.kit.size {
		return
	}
	a.kit.size, a.conf.Size = n, n
	if a.save != nil {
		a.save(a.conf)
	}
	a.turns = clearEvery
	a.render()
}

func (a *app) turn(by int) {
	n := a.n + by
	if n < 0 || n >= len(a.pages) {
		return
	}
	if rows := a.pages[n].rows; len(rows) > 0 {
		a.at[a.top()] = rows[0].id
	}
	a.turns++
	a.render()
}

func (a *app) tapped(x, y int) {
	p := image.Pt(x, y)
	if a.busy != "" {
		if len(a.stack) > 0 && y < headH && x < 260 {
			a.hitAt(p)
		}
		return
	}
	if a.hitAt(p) {
		return
	}
	if a.menu != nil || a.asking != nil {
		a.menu, a.asking = nil, nil
		a.render()
		return
	}
	if a.sel != nil && a.choose(p) {
		return
	}
	w, h := a.c.Rect.Dx(), a.c.Rect.Dy()
	if a.focus != nil && y >= h-a.kb.covers(a.focus) {
		return
	}
	if a.focus != nil && a.focus.panel == nil { // a tap off the keyboard puts it away
		if y < h-a.kb.height() {
			a.focus = nil
			a.render()
		}
		return
	}
	if y < headH {
		return
	}
	if x < w*3/10 {
		a.turn(-1)
	} else {
		a.turn(1)
	}
}

func (a *app) hitAt(p image.Point) bool {
	for _, t := range a.hits {
		if p.In(t.r) {
			t.do(p.X-t.r.Min.X, p.Y-t.r.Min.Y)
			return true
		}
	}
	return false
}

func (a *app) handle(e event) {
	switch e.kind {
	case "close":
		a.done = true
	case "expose":
		a.scr.redraw()
		a.scr.show(a.c)
	case "press":
		a.down, a.last, a.held = &e, e, false
		time.AfterFunc(holdTime, func() {
			a.todo <- func() {
				if a.down == &e && !a.held && abs(a.last.x-e.x) < 50 && abs(a.last.y-e.y) < 50 {
					a.hold(image.Pt(e.x, e.y))
				}
			}
		})
	case "move":
		if a.last = e; a.down != nil && a.sel != nil && a.sel.drag {
			a.drag(image.Pt(e.x, e.y))
		}
	case "cancel": // a second finger: what was being chosen stands, and nothing is tapped
		if a.down != nil && a.held {
			a.handle(event{"release", a.last.x, a.last.y})
		}
		a.down = nil
	case "release":
		d := a.down
		a.down = nil
		if d == nil {
			return
		}
		if a.held {
			if a.sel != nil && a.sel.drag {
				a.drag(image.Pt(e.x, e.y))
				a.sel.drag = false
				a.paint()
			}
			return
		}
		now := time.Now()
		a.active += min(now.Sub(a.lastTap), 3*time.Minute)
		a.lastTap = now
		dx, dy := e.x-d.x, e.y-d.y
		if abs(dx) > 180 && abs(dx) > 2*abs(dy) {
			if a.busy == "" && (a.focus == nil || a.focus.panel != nil) && a.menu == nil && a.asking == nil {
				if dx < 0 {
					a.turn(1)
				} else {
					a.turn(-1)
				}
			}
			return
		}
		if abs(dx) < 90 && abs(dy) < 90 {
			a.tapped(d.x, d.y)
		}
	}
}

func (a *app) run() {
	a.render()
	for !a.done {
		select {
		case e := <-a.scr.events():
			// Of a finger's movements only the latest counts.
			for e.kind == "move" && len(a.scr.events()) > 0 {
				next := <-a.scr.events()
				if next.kind != "move" {
					a.handle(e)
				}
				e = next
			}
			a.handle(e)
		case f := <-a.todo:
			f()
		}
	}
}

func abs(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
