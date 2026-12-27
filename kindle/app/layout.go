package main

import (
	"image"
	"math"
	"strconv"
	"strings"
	"unicode"
)

// Layout. Everything on a page, the book's text and the app's own controls alike, is a row: a strip of fixed height
// that draws itself and says what a tap on it does. A screen's content is a list of rows, cut into pages.

type hit struct {
	r    image.Rectangle // within the row
	do   func(x, y int)  // the tap's place, from the rectangle's corner
	name string          // a button's label (the tests press by it)
}

type row struct {
	id   string // stable across layouts: the page shown is found again by it
	h    int
	keep bool // not the last row on a page: a heading, a question before its options
	gap  bool // white space: dropped at the top of a page
	page int  // the book's page number, 0 for none
	draw func(c *canvas, x, y int)
	hits []hit
	// The book's words on it, which can be chosen and highlighted; and the book's figure it shows.
	words []word
	fig   *figureRef
}

type figureRef struct {
	unit, block int
	label       string
}

type page struct {
	rows []row
}

// paginate cuts rows into pages of height h. Rows that keep with the next move on together, unless they alone
// would fill a page.
func paginate(rows []row, h int) []page {
	var out []page
	var cur []row
	used := 0
	flush := func() {
		if len(cur) > 0 {
			out = append(out, page{cur})
		}
		cur, used = nil, 0
	}
	for i := 0; i < len(rows); {
		// A group: rows up to and including the first that may end a page.
		j, gh := i, 0
		for j < len(rows) {
			gh += rows[j].h
			j++
			if !rows[j-1].keep {
				break
			}
		}
		if gh > h { // no page holds it: place its rows one by one
			j, gh = i+1, rows[i].h
		}
		if used+gh > h && used > 0 {
			if rows[i].gap && j == i+1 {
				i = j
				flush()
				continue
			}
			flush()
		}
		for ; i < j; i++ {
			if rows[i].gap && len(cur) == 0 {
				continue
			}
			cur = append(cur, rows[i])
			used += rows[i].h
		}
	}
	flush()
	if len(out) == 0 {
		out = []page{{}}
	}
	return out
}

// flow collects rows w pixels wide.
type flow struct {
	*kit
	w    int
	id   string
	n    int
	page int
	rows []row
	// The block of the book's text being laid out; nil for everything else.
	track *tracker
}

// kit is what laying out needs, shared by every flow.
type kit struct {
	fonts *fontSet
	core  *core
	size  int // the book text's size in pixels
	image func(path string) *image.Gray
}

func (k *kit) flow(w int) *flow { return &flow{kit: k, w: w} }

// mark names the rows that follow, so that each keeps its id whatever is laid out before it.
func (f *flow) mark(id string) { f.id, f.n = id, 0 }

func (f *flow) add(r row) {
	r.id = f.id + "." + strconv.Itoa(f.n)
	f.n++
	r.page = f.page
	f.rows = append(f.rows, r)
}

func (f *flow) gap(h int) {
	if n := len(f.rows); n > 0 && f.rows[n-1].gap {
		f.rows[n-1].h = max(h, f.rows[n-1].h)
		return
	}
	f.add(row{h: h, gap: true})
}

// keepLast ties the last row (and any gap after it) to what comes next.
func (f *flow) keepLast() {
	for i := len(f.rows) - 1; i >= 0; i-- {
		f.rows[i].keep = true
		if !f.rows[i].gap {
			return
		}
	}
}

// ---------- lines of text ----------

type atom struct {
	w, asc, desc int
	space        bool // white space before it: a line may break here
	brk          bool // a line break before it
	fig          string
	src          string                    // what it says: a word, or a formula as $TeX$
	tight        bool                      // no space before it, though the line may break there (Chinese and Japanese)
	draw         func(c *canvas, x, y int) // y: the baseline
}

type line struct {
	atoms     []atom
	xs        []int
	asc, desc int
}

func isWide(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) || r >= 0x3000 && r <= 0x303f || r >= 0xff00 && r <= 0xffef
}

func (f *flow) atoms(runs []run, st style, maxW int) []atom {
	var out []atom
	space, brk := false, false
	push := func(a atom) {
		a.space, a.brk = space || a.space, brk
		space, brk = false, false
		out = append(out, a)
	}
	for _, r := range runs {
		switch {
		case r.Br == 1:
			if brk { // two in a row: an empty line
				push(atom{asc: st.size * 3 / 4, desc: st.size / 4})
			}
			brk = true
		case r.Tex != "":
			push(f.formulaAtom(r.Tex, false, st, maxW))
		case r.Img != "":
			if img := f.image(r.Img); img != nil {
				img = fit(img, maxW, 900)
				h := img.Rect.Dy()
				push(atom{w: img.Rect.Dx(), asc: h, draw: func(c *canvas, x, y int) { c.image(img, x, y-h) }})
			} else {
				push(f.word("[picture]", st, run{}))
			}
		case r.S != "":
			s := st
			s.b, s.i = s.b || r.B == 1, s.i || r.I == 1
			if r.Code == 1 {
				s = style{fam: 'm', b: s.b, size: st.size * 7 / 8}
			}
			if r.Sup != 0 {
				s.size = s.size * 7 / 10
			}
			word := strings.Builder{}
			end := func() {
				if word.Len() > 0 {
					push(f.word(word.String(), s, r))
					word.Reset()
				}
			}
			for _, ch := range r.S {
				switch {
				case ch == '\u00a0' || ch == '\u202f':
					word.WriteRune('\u00a0')
				case unicode.IsSpace(ch):
					end()
					space = true
				case unicode.Is(unicode.Cf, ch): // marks that are not drawn: direction, soft hyphens
				case isWide(ch):
					end()
					a := f.word(string(ch), s, r)
					push(a)
					// Chinese and Japanese may break before any character but closing marks: a break with no space's width.
					if n := len(out) - 1; !out[n].space && !strings.ContainsRune("、。，．・：；？！」』）】〕》〉ー", ch) {
						out[n].space, out[n].tight = true, true
						d, w := out[n].draw, out[n].w
						sp := f.fonts.width(st, " ")
						out[n].w = w - sp
						out[n].draw = func(c *canvas, x, y int) { d(c, x-sp, y) }
					}
				default:
					word.WriteRune(ch)
					if (ch == '-' || ch == '–' || ch == '—' || ch == '/') && word.Len() > 6 && s.fam != 'm' {
						end() // a compound longer than a line breaks after its dash
					}
				}
			}
			end()
		}
	}
	return out
}

func (f *flow) word(s string, st style, r run) atom {
	w := f.fonts.width(st, s)
	dy := 0
	if r.Sup > 0 {
		dy = -st.size / 2
	} else if r.Sup < 0 {
		dy = st.size / 4
	}
	link, under := r.Fig != "", r.U == 1
	return atom{w: w, asc: st.size*4/5 - dy, desc: st.size/4 + dy, fig: r.Fig, src: s, draw: func(c *canvas, x, y int) {
		f.fonts.text(c, st, s, x, y+dy, black)
		if under || link {
			t := max(2, st.size/20)
			if link { // a dotted line: the figure this names can be opened
				for i := 0; i < w; i += 4 * t {
					c.fill(x+i, y+st.size/8, 2*t, t, dark)
				}
			} else {
				c.fill(x, y+st.size/8, w, t, black)
			}
		}
	}}
}

// formulaAtom draws TeX; one that cannot be read is shown as written.
func (f *flow) formulaAtom(tex string, display bool, st style, maxW int) atom {
	m := f.core.formula(tex, display)
	if m.Err != "" {
		s := style{fam: 'm', size: st.size * 3 / 4}
		t := f.fonts.clip(s, tex, maxW)
		return atom{w: f.fonts.width(s, t), asc: s.size, desc: s.size / 3, src: "$" + tex + "$", draw: func(c *canvas, x, y int) { f.fonts.text(c, s, t, x, y, dark) }}
	}
	k := float64(st.size) / 1000 * 1.04
	if w := m.W * k; w > float64(maxW) {
		k *= float64(maxW) / w
	}
	up := func(v float64) int { return int(math.Ceil(v * k)) }
	return atom{w: up(m.W), asc: max(up(m.H), 1), desc: max(up(m.D), 0), src: "$" + tex + "$", draw: func(c *canvas, x, y int) {
		for i := range m.Ops {
			op := &m.Ops[i]
			at := func(px, py float64) point {
				return point{float64(x) + (op.M[0]*px+op.M[2]*py+op.M[4]-m.X)*k, float64(y) + (op.M[1]*px+op.M[3]*py+op.M[5])*k}
			}
			var clip image.Rectangle
			if len(op.C) == 4 {
				clip = image.Rect(int(math.Floor(float64(x)+(op.C[0]-m.X)*k)), int(math.Floor(float64(y)+op.C[1]*k)), int(math.Ceil(float64(x)+(op.C[2]-m.X)*k)), int(math.Ceil(float64(y)+op.C[3]*k)))
			}
			p := &path{}
			switch {
			case op.P != "":
				svgPath(p, op.P, at)
			case len(op.R) == 4:
				a, b := at(op.R[0], op.R[1]), at(op.R[0]+op.R[2], op.R[1]+op.R[3])
				x0, y0, x1, y1 := math.Min(a.x, b.x), math.Min(a.y, b.y), math.Max(a.x, b.x), math.Max(a.y, b.y)
				// Rules of a pixel or two are set on whole pixels, so that every fraction bar looks the same.
				if h := y1 - y0; h < 5 {
					c.fill(int(math.Round(x0)), int(math.Round(y0)), int(math.Round(x1-x0)), max(2, int(math.Round(h))), black)
					continue
				}
				if w := x1 - x0; w < 5 {
					c.fill(int(math.Round(x0)), int(math.Round(y0)), max(2, int(math.Round(w))), int(math.Round(y1-y0)), black)
					continue
				}
				p.poly(point{x0, y0}, point{x1, y0}, point{x1, y1}, point{x0, y1})
			case op.T != "":
				o := at(0, 0)
				f.fonts.text(c, style{fam: 's', size: max(8, int(884*k))}, op.T, int(o.x), int(o.y), black)
				continue
			}
			c.draw(p, black, 1, clip)
		}
	}}
}

func (f *flow) wrap(atoms []atom, st style, w int) []line {
	sp := f.fonts.width(st, " ")
	var out []line
	cur := line{}
	x := 0
	flush := func() {
		if len(cur.atoms) > 0 {
			out = append(out, cur)
		}
		cur, x = line{}, 0
	}
	for i := 0; i < len(atoms); {
		// What has no space inside it stays together: "(" and a formula, a word and its comma.
		j, ww := i, 0
		for j < len(atoms) {
			ww += atoms[j].w
			j++
			if j < len(atoms) && (atoms[j].space || atoms[j].brk) {
				break
			}
		}
		if atoms[i].brk {
			flush()
		}
		if len(cur.atoms) > 0 && x+sp+ww > w {
			flush()
		}
		if len(cur.atoms) > 0 && atoms[i].space {
			x += sp
		}
		for ; i < j; i++ {
			if x+atoms[i].w > w && len(cur.atoms) > 0 && ww > w { // longer than a line: broken where it must be
				flush()
			}
			cur.atoms, cur.xs = append(cur.atoms, atoms[i]), append(cur.xs, x)
			cur.asc, cur.desc = max(cur.asc, atoms[i].asc), max(cur.desc, atoms[i].desc)
			x += atoms[i].w
		}
	}
	flush()
	return out
}

func (l line) width() int {
	if n := len(l.atoms); n > 0 {
		return l.xs[n-1] + l.atoms[n-1].w
	}
	return 0
}

// para lays runs out as lines; left is the text's distance from the flow's edge. onFig opens a figure named.
func (f *flow) para(runs []run, st style, left int, center bool, lead int, before func(c *canvas, x, y, h int, first bool, base int), onFig func(string)) {
	w := f.w - left
	lines := f.wrap(f.atoms(runs, st, w), st, w)
	for n, l := range lines {
		asc, desc := max(l.asc, st.size*4/5), max(l.desc, st.size/4)
		h := max(asc+desc+st.size/6, st.size*lead/100)
		base := asc + (h-asc-desc)/2
		off := left
		if center {
			off += (w - l.width()) / 2
		}
		r := row{h: h, draw: func(c *canvas, x, y int) {
			if before != nil {
				before(c, x, y, h, n == 0, y+base)
			}
			for i, a := range l.atoms {
				if a.draw != nil {
					a.draw(c, x+off+l.xs[i], y+base)
				}
			}
		}}
		r.words = f.track.words(l, off, 0, h)
		if onFig != nil {
			for i, a := range l.atoms {
				if a.fig != "" {
					r.hits = append(r.hits, hit{image.Rect(off+l.xs[i]-20, -10, off+l.xs[i]+a.w+20, h+10), func(int, int) { onFig(a.fig) }, a.fig})
				}
			}
		}
		// No single line of a paragraph alone at a page's foot or head.
		r.keep = len(lines) > 2 && (n == 0 || n == len(lines)-2) || len(lines) == 2 && n == 0
		f.add(r)
	}
}

type mdOpts struct {
	html, bold, center bool
	size               int
	figs               []string
	onFig              func(string)
}

// md lays Markdown out in the book's face.
func (f *flow) md(src string, o mdOpts) {
	size := o.size
	if size == 0 {
		size = f.size
	}
	for n, b := range f.core.markdown(src, o.html, o.figs) {
		if n > 0 {
			if b.Depth > 0 && b.Mark != "" {
				f.gap(size / 4)
			} else {
				f.gap(size * 6 / 10)
			}
		}
		left := b.Quote*size + b.Depth*size*13/10
		st := style{fam: 's', b: o.bold, size: size}
		quote, mark, depth := b.Quote, b.Mark, b.Depth
		before := func(c *canvas, x, y, h int, first bool, base int) {
			for q := 0; q < quote; q++ {
				c.fill(x+q*size+size/4, y, 4, h, mid)
			}
			if first && mark != "" {
				mst := style{fam: 's', size: size}
				f.fonts.text(c, mst, mark, x+quote*size+depth*size*13/10-size/3-f.fonts.width(mst, mark), base, black)
			}
		}
		switch b.K {
		case "p":
			f.para(b.Runs, st, left, o.center || b.Centre == 1, 145, before, o.onFig)
		case "h":
			st.b = true
			st.size = size * []int{100, 130, 120, 110, 104, 100, 100}[min(b.Level, 6)] / 100
			f.para(b.Runs, st, left, o.center, 130, before, o.onFig)
			f.keepLast()
		case "math":
			f.display(b.Tex, st, left)
		case "code":
			for _, l := range b.Runs {
				ms := style{fam: 'm', size: size * 8 / 10}
				h := ms.size * 14 / 10
				f.add(row{h: h, draw: func(c *canvas, x, y int) {
					f.fonts.text(c, ms, f.fonts.clip(ms, strings.ReplaceAll(l.S, "\t", "    "), f.w-left), x+left, y+ms.size, black)
				}})
			}
		case "table":
			f.table(b.Rows, st, left)
		case "hr":
			f.add(row{h: size, draw: func(c *canvas, x, y int) { c.fill(x+f.w/3, y+size/2, f.w/3, 3, mid) }})
		}
	}
}

func (f *flow) display(tex string, st style, left int) {
	a := f.formulaAtom(tex, true, st, f.w-left)
	pad := st.size / 3
	h := a.asc + a.desc + 2*pad
	f.add(row{h: h, words: f.track.words(line{atoms: []atom{a}, xs: []int{0}}, left+(f.w-left-a.w)/2, 0, h),
		draw: func(c *canvas, x, y int) { a.draw(c, x+left+(f.w-left-a.w)/2, y+pad+a.asc) }})
}

func (f *flow) table(rows [][][]run, st style, left int) {
	st.size = st.size * 85 / 100
	n := 0
	for _, r := range rows {
		n = max(n, len(r))
	}
	if n == 0 {
		return
	}
	// Each column as wide as its longest cell on one line; all shrunk together when that is too wide.
	pad := st.size / 2
	avail := f.w - left - 2*pad*n
	want := make([]int, n)
	for _, r := range rows {
		for i, cell := range r {
			w := 0
			for _, l := range f.wrap(f.atoms(cell, st, avail), st, 1<<20) {
				w = max(w, l.width())
			}
			want[i] = max(want[i], w, st.size)
		}
	}
	total := 0
	for _, w := range want {
		total += w
	}
	if total > avail {
		// Narrow columns keep their width; the wide ones share what is left.
		fair, rest, wide := avail/n, avail, 0
		for _, w := range want {
			if w <= fair {
				rest -= w
			} else {
				wide += w
			}
		}
		for i, w := range want {
			if w > fair {
				want[i] = rest * w / wide
			}
		}
	}
	for ri, r := range rows {
		cells := make([][]line, len(r))
		h := 0
		lh := st.size * 135 / 100
		heights := make([][]int, len(r))
		for i, cell := range r {
			cells[i] = f.wrap(f.atoms(cell, st, want[i]), st, want[i])
			ch := 0
			for _, l := range cells[i] {
				x := max(lh, l.asc+l.desc+st.size/5)
				heights[i] = append(heights[i], x)
				ch += x
			}
			h = max(h, ch)
		}
		h += pad
		var words []word
		for i, x := 0, left; i < len(cells); i++ {
			y := pad / 2
			for j, l := range cells[i] {
				words = append(words, f.track.words(l, x+pad, y, heights[i][j])...)
				y += heights[i][j]
			}
			x += want[i] + 2*pad
		}
		f.add(row{h: h, keep: ri == 0, words: words, draw: func(c *canvas, x, y int) {
			cx := x + left
			for i, ls := range cells {
				cy := y + pad/2
				for j, l := range ls {
					base := cy + max(l.asc, st.size*4/5) + st.size/10
					for k, a := range l.atoms {
						if a.draw != nil {
							a.draw(c, cx+pad+l.xs[k], base)
						}
					}
					cy += heights[i][j]
				}
				cx += want[i] + 2*pad
			}
			t := 2
			if ri == 0 {
				t = 4
			}
			c.fill(x+left, y+h-t, cx-x-left, t, dark)
		}})
	}
}

// picture adds an image, scaled down to fit, with its label.
func (f *flow) picture(img *image.Gray, maxH int, label string) {
	img = fit(img, f.w, maxH)
	w, h := img.Rect.Dx(), img.Rect.Dy()
	f.add(row{h: h, keep: label != "", draw: func(c *canvas, x, y int) { c.image(img, x+(f.w-w)/2, y) }})
	if label != "" {
		f.gap(f.size / 4)
		f.keepLast()
		f.say(label, style{fam: 'u', size: f.size * 3 / 4}, true)
	}
}

// say sets the app's own words (plain text).
func (f *flow) say(s string, st style, center bool) {
	f.para([]run{{S: s}}, st, 0, center, 135, nil, nil)
}

// ---------- pictures ----------

// fit scales a picture to w by h: down as far as it takes, up to twice its size (the screen has 300 dots an inch, and
// pictures are made for a third of that).
func fit(src *image.Gray, w, h int) *image.Gray {
	sw, sh := src.Rect.Dx(), src.Rect.Dy()
	if sw == 0 || sh == 0 {
		return src
	}
	k := math.Min(2, math.Min(float64(w)/float64(sw), float64(h)/float64(sh)))
	dw, dh := max(1, int(float64(sw)*k)), max(1, int(float64(sh)*k))
	if k == 1 {
		return src
	}
	dst := image.NewGray(image.Rect(0, 0, dw, dh))
	if k > 1 { // between the four nearest
		for y := 0; y < dh; y++ {
			fy := math.Max(0, (float64(y)+0.5)/k-0.5)
			y0 := min(int(fy), sh-1)
			y1, ty := min(y0+1, sh-1), int((fy-float64(y0))*256)
			for x := 0; x < dw; x++ {
				fx := math.Max(0, (float64(x)+0.5)/k-0.5)
				x0 := min(int(fx), sw-1)
				x1, tx := min(x0+1, sw-1), int((fx-float64(x0))*256)
				a := int(src.Pix[y0*src.Stride+x0])*(256-tx) + int(src.Pix[y0*src.Stride+x1])*tx
				b := int(src.Pix[y1*src.Stride+x0])*(256-tx) + int(src.Pix[y1*src.Stride+x1])*tx
				dst.Pix[y*dst.Stride+x] = uint8((a*(256-ty) + b*ty) >> 16)
			}
		}
		return dst
	}
	for y := 0; y < dh; y++ { // the mean of what falls on each dot
		y0 := y * sh / dh
		y1 := max((y+1)*sh/dh, y0+1)
		for x := 0; x < dw; x++ {
			x0 := x * sw / dw
			x1 := max((x+1)*sw/dw, x0+1)
			sum := 0
			for j := y0; j < y1; j++ {
				for _, v := range src.Pix[j*src.Stride+x0 : j*src.Stride+x1] {
					sum += int(v)
				}
			}
			dst.Pix[y*dst.Stride+x] = uint8(sum / ((x1 - x0) * (y1 - y0)))
		}
	}
	return dst
}
