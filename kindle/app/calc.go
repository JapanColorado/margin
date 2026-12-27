package main

import (
	"image"
	"strings"
)

// The calculator: the web app's engine (web/src/calc/), below the question, which stays in use above it. It never
// sees an answer; what it may do is the question's (`calculator`: none, arithmetic, full).

type calcLine struct {
	line string
	r    *calculated
}

type calcBook struct {
	field field
	lines []calcLine
	err   string
	busy  bool
}

// calcButton is the way to the calculator beside a question's Check, where the question allows it. into: the answer's
// field, when a number goes there.
func (a *app) calcButton(book *int, level string, into *field) []button {
	if level == "none" {
		return nil
	}
	if level == "" {
		level = "full"
	}
	return []button{{label: "Calculator", do: func() { a.calculator(book, level, into) }}}
}

func (a *app) calculator(book *int, level string, into *field) {
	id := 0
	if book != nil {
		id = *book
	}
	b := a.calcs[id]
	if b == nil {
		b = &calcBook{}
		a.calcs[id] = b
	}
	t := &b.field
	t.mode, t.hint, t.cur = "calc", "e.g. 2/15 + 1", len([]rune(t.text))
	b.err = ""
	t.enter = func() {
		a.focus = t
		line := strings.TrimSpace(t.text)
		if line == "" || b.busy {
			return
		}
		b.busy, b.err = true, ""
		degrees := a.degrees
		a.beside(func() func() {
			r := a.kit.core.calculate(id, level, line, degrees)
			for _, tex := range []string{r.Out, r.Frac} {
				if tex != "" {
					a.kit.core.formula(tex, false)
				}
			}
			return func() {
				if b.busy = false; r.Err != "" {
					b.err = r.Err
				} else {
					b.lines = append(b.lines, calcLine{line, r})
					t.text, t.cur = "", 0
				}
				a.render()
			}
		})
	}
	t.panel = func(f *flow) { a.calcPanel(f, id, b, into) }
	a.edit(t)
	a.kb.layer = "calc"
	a.render()
}

const calcRows = 3

func (a *app) calcPanel(f *flow, id int, b *calcBook, into *field) {
	st := style{fam: 'u', size: 42}
	last := b.lines[max(0, len(b.lines)-calcRows):]
	for i := 0; i < calcRows-len(last); i++ {
		f.add(row{h: 88})
	}
	for _, l := range last {
		out := "$" + l.r.Out + "$"
		if l.r.Out == "" {
			out = "✓"
		} else if l.r.Frac != "" {
			out += " or $" + l.r.Frac + "$"
		}
		var runs []run
		for i, s := range strings.Split(out, "$") {
			if i%2 == 1 {
				runs = append(runs, run{Tex: s})
			} else if s != "" {
				runs = append(runs, run{S: s})
			}
		}
		ls := f.wrap(f.atoms(runs, style{fam: 's', size: 44}, f.w*6/10), style{fam: 's', size: 44}, f.w*6/10)
		typed := f.fonts.clip(st, l.line, f.w*4/10-30)
		r := row{h: 88, draw: func(c *canvas, x, y int) {
			f.fonts.text(c, st, typed, x, y+58, dark)
			if len(ls) > 0 {
				off := f.w - ls[0].width()
				for i, at := range ls[0].atoms {
					if at.draw != nil {
						at.draw(c, x+off+ls[0].xs[i], y+58)
					}
				}
			}
			c.fill(x, y+86, f.w, 2, light)
		}, hits: []hit{{image.Rect(0, 0, f.w*4/10, 88), tap(func() { b.field.text = l.line; b.field.cur = len([]rune(l.line)); a.render() }), "line"}}}
		if l.r.Text != "" {
			r.hits = append(r.hits, hit{image.Rect(f.w*4/10, 0, f.w, 88), tap(func() { b.field.insert(l.r.Text); a.render() }), "value"})
		}
		f.add(r)
	}
	f.gap(10)
	s := []rune(b.field.text)
	cur := min(b.field.cur, len(s))
	shown := string(s[:cur]) + "|" + string(s[cur:])
	// The end that holds the caret, when it is longer than the line.
	for r := []rune(shown); f.fonts.width(style{fam: 'u', size: 46}, shown) > f.w-60 && len(r) > 1; shown = string(r) {
		if cur > 20 {
			r, cur = r[1:], cur-1
		} else {
			r = r[:len(r)-1]
		}
	}
	f.add(row{h: 100, draw: func(c *canvas, x, y int) {
		c.frame(x, y, f.w, 100, 5, black)
		ink := uint8(black)
		if len(s) == 0 {
			shown, ink = b.field.hint, mid
		}
		f.fonts.text(c, style{fam: 'u', size: 46}, shown, x+26, y+64, ink)
	}})
	note := b.err
	if b.busy {
		note = "Working it out…"
	}
	f.add(row{h: 52, draw: func(c *canvas, x, y int) {
		f.fonts.text(c, style{fam: 'u', size: 34}, f.fonts.clip(style{fam: 'u', size: 34}, note, f.w), x, y+38, black)
	}})
	var bs []button
	if into != nil {
		put := button{label: "Put in answer", primary: true}
		if n := len(b.lines); n > 0 && b.lines[n-1].r.Text != "" {
			put.do = func() { into.text = b.lines[n-1].r.Text; a.focus = nil; a.render() }
		}
		bs = append(bs, put)
	}
	unit := "Radians"
	if a.degrees {
		unit = "Degrees"
	}
	bs = append(bs, button{label: unit, do: func() { a.degrees = !a.degrees; a.render() }},
		button{label: "Clear", do: func() {
			b.lines, b.err, b.field.text = nil, "", ""
			a.beside(func() func() { a.kit.core.resetCalculator(id); return nil })
			a.render()
		}},
		button{label: "Close", do: func() { a.focus = nil; a.render() }})
	f.buttons(bs, true)
}
