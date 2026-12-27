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
}

func newApp(scr screen, k *kit, api *client, conf config) *app {
	w, h := scr.size()
	a := &app{scr: scr, c: newCanvas(w, h), kit: k, api: api, conf: conf, at: map[view]string{}, todo: make(chan func(), 64), lastTap: time.Now()}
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
	a.busy, a.fault, a.focus = label, "", nil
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
			if replace && len(a.stack) > 0 {
				delete(a.at, a.top())
				a.stack = a.stack[:len(a.stack)-1]
			}
			a.stack = append(a.stack, v)
			a.active, a.lastTap = 0, time.Now()
			a.turns = clearEvery // a new screen starts clean
		}, nil
	})
}

func (a *app) back() {
	a.busy, a.fault, a.focus = "", "", nil
	if len(a.stack) > 1 {
		delete(a.at, a.top())
		a.stack = a.stack[:len(a.stack)-1]
	}
	if h, ok := a.top().(*home); ok {
		h.reload()
		return
	}
	a.turns = clearEvery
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
	w, h := a.c.Rect.Dx(), a.c.Rect.Dy()
	bodyTop, bodyH := headH+padY, h-headH-footH-2*padY
	if a.focus != nil {
		bodyH = h - headH - a.kb.height() - 2*padY
	}
	a.hits = nil
	a.pages = paginate(a.lay(v), bodyH)
	a.n = max(0, find(a.pages, a.at[v]))
	if a.focus != nil {
		for n, p := range a.pages {
			for _, r := range p.rows {
				if r.id == "field.0" {
					a.n = n
				}
			}
		}
	}
	laid := time.Now()
	c := a.c
	c.fill(0, 0, w, h, white)

	// ---- the page
	y := bodyTop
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
	} else {
		foot := itoa(a.n+1) + " of " + itoa(len(a.pages))
		if len(a.pages) > 1 {
			a.fonts().text(c, bar, foot, w-marginX-a.fonts().width(bar, foot), h-34, dark)
		}
		if pageNo > 0 {
			a.fonts().text(c, bar, "p. "+itoa(pageNo), marginX, h-34, dark)
		}
	}
	switch {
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
	drawn := time.Now()
	a.scr.show(c)
	if d := time.Since(from); d > 250*time.Millisecond {
		log.Printf("a slow page (%T): layout %v, drawing %v, sending %v", v, laid.Sub(from).Round(time.Millisecond), drawn.Sub(laid).Round(time.Millisecond), time.Since(drawn).Round(time.Millisecond))
	}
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
	x, y := marginX, a.c.Rect.Dy()-h-footH-20
	a.c.fill(x-8, y-8, a.width()+16, h+16, white)
	a.c.frame(x, y, a.width(), h, 6, black)
	at := y + 40
	var hits []hit
	for _, r := range f.rows {
		if r.draw != nil {
			r.draw(a.c, x+40, at)
		}
		for _, t := range r.hits {
			hits = append(hits, hit{t.r.Add(image.Pt(x+40, at)), t.do, t.name})
		}
		at += r.h
	}
	if bs != nil {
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
	w, h := a.c.Rect.Dx(), a.c.Rect.Dy()
	if a.focus != nil { // a tap off the keyboard puts it away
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
		a.down = &e
	case "release":
		d := a.down
		a.down = nil
		if d == nil {
			return
		}
		now := time.Now()
		a.active += min(now.Sub(a.lastTap), 3*time.Minute)
		a.lastTap = now
		dx, dy := e.x-d.x, e.y-d.y
		if abs(dx) > 180 && abs(dx) > 2*abs(dy) {
			if a.busy == "" && a.focus == nil {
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
