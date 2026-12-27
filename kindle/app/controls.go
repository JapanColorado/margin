package main

import (
	"image"
	"strings"
	"unicode/utf8"
)

// Controls: buttons, boxes and text fields as rows, and the on-screen keyboard. (The Kindle's own keyboard types
// only into Kindle's own text fields.)

const buttonH = 112

type button struct {
	label, sub string
	on         bool
	primary    bool
	do         func() // nil: shown but not to be tapped
}

func (b button) draw(f *fontSet, c *canvas, x, y, w, h int) {
	ink := uint8(black)
	if b.do == nil && !b.on {
		ink = mid
	}
	if b.on || b.primary && b.do != nil {
		c.fill(x, y, w, h, black)
		ink = white
	} else {
		c.frame(x, y, w, h, 3, ink)
	}
	st := style{fam: 'u', b: b.primary, size: 42}
	base := y + h/2 + 15
	if b.sub != "" {
		sub := style{fam: 'u', size: 32}
		s := f.clip(sub, b.sub, w-20)
		f.text(c, sub, s, x+(w-f.width(sub, s))/2, base+32, ink)
		base -= 18
	}
	s := f.clip(st, b.label, w-20)
	f.text(c, st, s, x+(w-f.width(st, s))/2, base, ink)
}

// buttons sets a row of buttons, going on to more rows when they do not fit. even: all the same width, filling the row.
func (f *flow) buttons(bs []button, even bool) {
	const gap = 20
	h := buttonH
	var widths []int
	for _, b := range bs {
		w := max(150, f.fonts.width(style{fam: 'u', b: b.primary, size: 42}, b.label)+76)
		if b.sub != "" {
			h = buttonH + 26
			w = max(w, f.fonts.width(style{fam: 'u', size: 32}, b.sub)+50)
		}
		if even {
			w = (f.w - gap*(len(bs)-1)) / len(bs)
		}
		widths = append(widths, min(w, f.w))
	}
	for i := 0; i < len(bs); {
		x, j := 0, i
		r := row{h: h}
		var at []int
		for j < len(bs) && (j == i || x+widths[j] <= f.w) {
			at = append(at, x)
			if bs[j].do != nil {
				r.hits = append(r.hits, hit{image.Rect(x, -8, x+widths[j], h+8), tap(bs[j].do), bs[j].label})
			}
			x += widths[j] + gap
			j++
		}
		line, ws := bs[i:j], widths[i:j]
		r.draw = func(c *canvas, x, y int) {
			for k, b := range line {
				b.draw(f.fonts, c, x+at[k], y, ws[k], h)
			}
		}
		f.add(r)
		if i = j; i < len(bs) {
			f.gap(gap)
			f.keepLast()
		}
	}
}

func tap(do func()) func(int, int) { return func(int, int) { do() } }

// box draws what content lays out inside a frame, as one row. do may be nil.
func (f *flow) box(name string, pad, left, line int, tone uint8, do func(), content func(in *flow), beside func(c *canvas, x, y, h int)) {
	in := f.kit.flow(f.w - 2*pad - left)
	in.mark("in")
	content(in)
	h := 2 * pad
	for _, r := range in.rows {
		h += r.h
	}
	f.add(row{h: h, draw: func(c *canvas, x, y int) {
		if line > 0 {
			c.frame(x, y, f.w, h, line, tone)
		}
		if beside != nil {
			beside(c, x, y, h)
		}
		at := y + pad
		for _, r := range in.rows {
			if r.draw != nil {
				r.draw(c, x+pad+left, at)
			}
			at += r.h
		}
	}})
	if do != nil {
		f.rows[len(f.rows)-1].hits = []hit{{image.Rect(0, 0, f.w, h), tap(do), name}}
	}
}

func (f *flow) rule(tone uint8) {
	f.add(row{h: 3, keep: true, draw: func(c *canvas, x, y int) { c.fill(x, y, f.w, 3, tone) }})
}

// label is a small heading of the app's own.
func (f *flow) label(s string) {
	f.say(s, style{fam: 'u', b: true, size: 36}, false)
	f.gap(10)
	f.keepLast()
}

func (f *flow) small(s string) { f.say(s, style{fam: 'u', size: 38}, false) }

// ---------- text fields ----------

type field struct {
	text  string
	cur   int    // the caret, in characters
	mode  string // text, number, email, code
	hint  string
	enter func() // the keyboard's Done; nil only closes it
	tall  bool
	// The calculator's: what stands above the keys, while the page under it stays in use.
	panel func(f *flow)
}

func (t *field) insert(s string) {
	r := []rune(t.text)
	t.cur = min(t.cur, len(r))
	t.text = string(r[:t.cur]) + s + string(r[t.cur:])
	t.cur += utf8.RuneCountInString(s)
}

func (t *field) back() {
	r := []rune(t.text)
	if t.cur = min(t.cur, len(r)); t.cur > 0 {
		t.text = string(r[:t.cur-1]) + string(r[t.cur:])
		t.cur--
	}
}

func (t *field) move(by int) { t.cur = max(0, min(utf8.RuneCountInString(t.text), t.cur+by)) }

// input sets a text field. A tap on it opens the keyboard.
func (f *flow) input(t *field, focused bool, focus func()) {
	line := 3
	if focused {
		line = 6
	}
	st := style{fam: 'u', size: 46}
	f.box("field", 26, 0, line, black, focus, func(in *flow) {
		s := t.text
		if focused {
			r := []rune(s)
			t.cur = min(t.cur, len(r))
			s = string(r[:t.cur]) + "|" + string(r[t.cur:])
		}
		if s == "" {
			in.add(row{h: 62, draw: func(c *canvas, x, y int) { f.fonts.text(c, st, t.hint, x, y+46, mid) }})
		} else {
			var runs []run
			for i, l := range strings.Split(s, "\n") {
				if i > 0 {
					runs = append(runs, run{Br: 1})
				}
				runs = append(runs, run{S: l})
			}
			in.para(runs, st, 0, false, 135, nil, nil)
		}
		if h := 250; t.tall && len(in.rows) > 0 {
			used := 0
			for _, r := range in.rows {
				used += r.h
			}
			if used < h {
				in.add(row{h: h - used})
			}
		}
	}, nil)
}

// ---------- the keyboard ----------

const keyH = 132

var layouts = map[string][]string{
	"abc":    {"q w e r t y u i o p", "a s d f g h j k l '", "SHIFT z x c v b n m , BACK", "?123 LEFT SPACE . RIGHT ENTER"},
	"ABC":    {"Q W E R T Y U I O P", "A S D F G H J K L \"", "shift Z X C V B N M ; BACK", "?123 LEFT SPACE . RIGHT ENTER"},
	"123":    {"1 2 3 4 5 6 7 8 9 0", "- / : ; ( ) $ % & @", "= + * ^ _ < > ? ! NL BACK", "abc LEFT SPACE . RIGHT ENTER"},
	"number": {"7 8 9 / ( )", "4 5 6 * ^ sqrt(", "1 2 3 - , %", "0 . + e pi BACK", "abc LEFT RIGHT ENTER"},
	"calc":   {"7 8 9 / ( ) BACK", "4 5 6 * ^ sqrt( ,", "1 2 3 - = x ans", "0 . e pi + LEFT RIGHT", "abc fn ENTER"},
	"fn":     {"sin( cos( tan( ln( log( exp(", "asin( acos( atan( abs( comb( perm(", "diff( integral( sum( prod( solve( !", "f(x)= f'(x) f(2) x y n", "abc 123 LEFT RIGHT BACK ENTER"},
	"email":  {"1 2 3 4 5 6 7 8 9 0", "q w e r t y u i o p", "a s d f g h j k l -", "@ z x c v b n m _ BACK", "LEFT + . .com RIGHT ENTER"},
	"code":   {"1 2 3", "4 5 6", "7 8 9", "BACK 0 ENTER"},
}

var keyNames = map[string]string{"SHIFT": "⇧", "shift": "⇧", "BACK": "⌫", "LEFT": "←", "RIGHT": "→", "NL": "↵", "ENTER": "Done", "SPACE": "", "sqrt(": "√", "pi": "π", "*": "×"}

type keyboard struct{ layer string }

func (k *keyboard) height() int { return len(layouts[k.layer])*(keyH+12) + 36 }

const panelH = 600

// covers is how much of the page a field's keyboard takes, with what stands above it.
func (k *keyboard) covers(t *field) int {
	if t.panel != nil {
		return k.height() + panelH
	}
	return k.height()
}

// draw sets the keys at the foot of the page and returns what each does.
func (k *keyboard) draw(f *fontSet, c *canvas, t *field, changed, done func()) []hit {
	w, top := c.Rect.Dx(), c.Rect.Dy()-k.height()
	c.fill(0, top, w, k.height(), pale)
	c.fill(0, top, w, 3, black)
	var out []hit
	for n, line := range layouts[k.layer] {
		keys := strings.Fields(line)
		units := 0
		size := func(s string) int {
			switch s {
			case "SPACE":
				return 8
			case "ENTER", "?123", "abc", "123", "fn", "SHIFT", "shift", "BACK":
				return 3
			}
			return 2
		}
		for _, s := range keys {
			units += size(s)
		}
		x := 14
		for i, s := range keys {
			kw := (w - 28) * size(s) / units
			if i == len(keys)-1 {
				kw = w - 14 - x
			}
			y := top + 24 + n*(keyH+12)
			name, ok := keyNames[s]
			if !ok {
				name = s
			}
			if s == "ENTER" && t.panel != nil {
				name = "Work out"
			}
			ink := uint8(black)
			if s == "ENTER" || s == "shift" {
				c.fill(x+5, y, kw-10, keyH, black)
				ink = white
			} else {
				c.fill(x+5, y, kw-10, keyH, white)
				c.frame(x+5, y, kw-10, keyH, 2, mid)
			}
			st := style{fam: 'u', size: 50}
			if len(name) > 3 {
				st.size = 40
			}
			f.text(c, st, name, x+(kw-f.width(st, name))/2, y+keyH/2+17, ink)
			do := func() {
				switch s {
				case "SHIFT":
					k.layer = "ABC"
				case "shift", "abc":
					k.layer = "abc"
				case "?123", "123":
					if k.layer = "123"; t.panel != nil {
						k.layer = "calc"
					}
				case "fn":
					k.layer = "fn"
				case "NL":
					if t.tall {
						t.insert("\n")
					}
				case "BACK":
					t.back()
				case "LEFT":
					t.move(-1)
				case "RIGHT":
					t.move(1)
				case "SPACE":
					t.insert(" ")
				case "ENTER":
					done()
					return
				default:
					t.insert(s)
					if k.layer == "ABC" {
						k.layer = "abc"
					}
				}
				changed()
			}
			out = append(out, hit{image.Rect(x, y-6, x+kw, y+keyH+6), tap(do), "key " + s})
			x += kw
		}
	}
	return out
}
