package main

import (
	"image"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"sync"

	"golang.org/x/image/font"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/font/sfnt"
	"golang.org/x/image/math/fixed"
	"golang.org/x/image/vector"
)

// Drawing: a grey canvas, text from the device's own fonts, filled outlines (formulas, figures) and boxes.

const (
	black = 0
	dark  = 85
	mid   = 150
	light = 215
	pale  = 236
	white = 255
)

type canvas struct {
	*image.Gray
}

func newCanvas(w, h int) *canvas {
	c := &canvas{image.NewGray(image.Rect(0, 0, w, h))}
	c.fill(0, 0, w, h, white)
	return c
}

func (c *canvas) fill(x, y, w, h int, v uint8) {
	r := image.Rect(x, y, x+w, y+h).Intersect(c.Rect)
	for j := r.Min.Y; j < r.Max.Y; j++ {
		row := c.Pix[c.PixOffset(r.Min.X, j):c.PixOffset(r.Max.X, j)]
		for i := range row {
			row[i] = v
		}
	}
}

// frame draws a box's outline, t thick, inside the box.
func (c *canvas) frame(x, y, w, h, t int, v uint8) {
	c.fill(x, y, w, t, v)
	c.fill(x, y+h-t, w, t, v)
	c.fill(x, y, t, h, v)
	c.fill(x+w-t, y, t, h, v)
}

// blend a coverage mask in one tone.
func (c *canvas) blend(mask *image.Alpha, at image.Point, v uint8) {
	r := mask.Rect.Sub(mask.Rect.Min).Add(at).Intersect(c.Rect)
	for y := r.Min.Y; y < r.Max.Y; y++ {
		src := mask.Pix[(y-at.Y)*mask.Stride+(r.Min.X-at.X):]
		dst := c.Pix[c.PixOffset(r.Min.X, y):]
		for x := 0; x < r.Dx(); x++ {
			if a := int(src[x]); a == 255 {
				dst[x] = v
			} else if a > 0 {
				dst[x] = uint8((int(dst[x])*(255-a) + int(v)*a) / 255)
			}
		}
	}
}

func (c *canvas) image(img *image.Gray, x, y int) {
	r := img.Rect.Sub(img.Rect.Min).Add(image.Pt(x, y)).Intersect(c.Rect)
	for j := r.Min.Y; j < r.Max.Y; j++ {
		copy(c.Pix[c.PixOffset(r.Min.X, j):c.PixOffset(r.Max.X, j)], img.Pix[(j-y)*img.Stride+(r.Min.X-x):])
	}
}

// ---------- outlines ----------

type point struct{ x, y float64 }

// path collects an outline in canvas coordinates and fills it.
type path struct {
	segs []seg
	box  [4]float64 // x0 y0 x1 y1
}
type seg struct {
	op byte // M L Q C Z
	p  [3]point
}

func (p *path) add(op byte, pts ...point) {
	s := seg{op: op}
	copy(s.p[:], pts)
	for _, q := range pts {
		if len(p.segs) == 0 {
			p.box = [4]float64{q.x, q.y, q.x, q.y}
		}
		p.box = [4]float64{math.Min(p.box[0], q.x), math.Min(p.box[1], q.y), math.Max(p.box[2], q.x), math.Max(p.box[3], q.y)}
	}
	p.segs = append(p.segs, s)
}

func (p *path) poly(pts ...point) {
	for i, q := range pts {
		if i == 0 {
			p.add('M', q)
		} else {
			p.add('L', q)
		}
	}
	p.add('Z')
}

// line adds a stroke as a filled strip, its ends extended by half its width so joints close.
func (p *path) line(a, b point, w float64) {
	dx, dy := b.x-a.x, b.y-a.y
	l := math.Hypot(dx, dy)
	if l == 0 {
		dx, l = 1, 1
	}
	ux, uy := dx/l*w/2, dy/l*w/2
	a, b = point{a.x - ux/2, a.y - uy/2}, point{b.x + ux/2, b.y + uy/2}
	p.poly(point{a.x - uy, a.y + ux}, point{b.x - uy, b.y + ux}, point{b.x + uy, b.y - ux}, point{a.x + uy, a.y - ux})
}

func (p *path) circle(c point, r float64) {
	const k = 0.5523
	p.add('M', point{c.x + r, c.y})
	p.add('C', point{c.x + r, c.y + k*r}, point{c.x + k*r, c.y + r}, point{c.x, c.y + r})
	p.add('C', point{c.x - k*r, c.y + r}, point{c.x - r, c.y + k*r}, point{c.x - r, c.y})
	p.add('C', point{c.x - r, c.y - k*r}, point{c.x - k*r, c.y - r}, point{c.x, c.y - r})
	p.add('C', point{c.x + k*r, c.y - r}, point{c.x + r, c.y - k*r}, point{c.x + r, c.y})
	p.add('Z')
}

// draw fills the outline in one tone; only what is inside clip shows (an empty clip: everything).
func (c *canvas) draw(p *path, v uint8, alpha float64, clip image.Rectangle) {
	if len(p.segs) == 0 {
		return
	}
	r := image.Rect(int(math.Floor(p.box[0])), int(math.Floor(p.box[1])), int(math.Ceil(p.box[2]))+1, int(math.Ceil(p.box[3]))+1)
	if r.Dx() > 8000 || r.Dy() > 8000 {
		return
	}
	vis := r.Intersect(c.Rect)
	if !clip.Empty() {
		vis = vis.Intersect(clip)
	}
	if vis.Empty() {
		return
	}
	z := vector.NewRasterizer(r.Dx(), r.Dy())
	f := func(q point) (float32, float32) {
		return float32(q.x - float64(r.Min.X)), float32(q.y - float64(r.Min.Y))
	}
	for _, s := range p.segs {
		ax, ay := f(s.p[0])
		bx, by := f(s.p[1])
		cx, cy := f(s.p[2])
		switch s.op {
		case 'M':
			z.ClosePath()
			z.MoveTo(ax, ay)
		case 'L':
			z.LineTo(ax, ay)
		case 'Q':
			z.QuadTo(ax, ay, bx, by)
		case 'C':
			z.CubeTo(ax, ay, bx, by, cx, cy)
		case 'Z':
			z.ClosePath()
		}
	}
	z.ClosePath()
	mask := image.NewAlpha(image.Rect(0, 0, r.Dx(), r.Dy()))
	z.Draw(mask, mask.Rect, image.Opaque, image.Point{})
	if alpha < 1 {
		for i, a := range mask.Pix {
			mask.Pix[i] = uint8(float64(a) * alpha)
		}
	}
	sub := mask.SubImage(vis.Sub(r.Min)).(*image.Alpha)
	c.blend(&image.Alpha{Pix: sub.Pix, Stride: sub.Stride, Rect: image.Rect(0, 0, vis.Dx(), vis.Dy())}, vis.Min, v)
}

// svgPath reads an outline's "d" (absolute commands, as MathJax writes them) through a transform.
func svgPath(p *path, d string, at func(x, y float64) point) {
	var cur, start, ctl [2]float64
	prev := byte(0)
	i := 0
	num := func() (float64, bool) {
		for i < len(d) && (d[i] == ' ' || d[i] == ',') {
			i++
		}
		j := i
		if j < len(d) && (d[j] == '-' || d[j] == '+') {
			j++
		}
		dot := false
		for j < len(d) && (d[j] >= '0' && d[j] <= '9' || d[j] == '.' && !dot) {
			dot = dot || d[j] == '.'
			j++
		}
		v, err := strconv.ParseFloat(d[i:j], 64)
		if err != nil {
			return 0, false
		}
		i = j
		return v, true
	}
	cmd := byte(0)
	for i < len(d) {
		if c := d[i]; c >= 'A' && c <= 'Z' {
			cmd = c
			i++
			if cmd == 'Z' {
				p.add('Z')
				cur, prev = start, 'Z'
				continue
			}
		} else if c == ' ' || c == ',' {
			i++
			continue
		}
		n := map[byte]int{'M': 2, 'L': 2, 'H': 1, 'V': 1, 'Q': 4, 'T': 2, 'C': 6}[cmd]
		if n == 0 {
			return
		}
		var a [6]float64
		for k := 0; k < n; k++ {
			v, ok := num()
			if !ok {
				return
			}
			a[k] = v
		}
		switch cmd {
		case 'M':
			cur = [2]float64{a[0], a[1]}
			start = cur
			p.add('M', at(cur[0], cur[1]))
			cmd = 'L'
			prev = 'M'
			continue
		case 'L':
			cur = [2]float64{a[0], a[1]}
		case 'H':
			cur[0] = a[0]
		case 'V':
			cur[1] = a[0]
		case 'Q', 'T':
			if cmd == 'Q' {
				ctl, cur = [2]float64{a[0], a[1]}, [2]float64{a[2], a[3]}
			} else {
				if prev == 'Q' || prev == 'T' {
					ctl = [2]float64{2*cur[0] - ctl[0], 2*cur[1] - ctl[1]}
				} else {
					ctl = cur
				}
				cur = [2]float64{a[0], a[1]}
			}
			p.add('Q', at(ctl[0], ctl[1]), at(cur[0], cur[1]))
			prev = cmd
			continue
		case 'C':
			cur = [2]float64{a[4], a[5]}
			p.add('C', at(a[0], a[1]), at(a[2], a[3]), at(a[4], a[5]))
			prev = cmd
			continue
		}
		p.add('L', at(cur[0], cur[1]))
		prev = cmd
	}
}

// ---------- text ----------

type style struct {
	fam  byte // 's' serif (the book), 'u' sans (the app's own words), 'm' mono
	b, i bool
	size int
}

// The device's fonts, read where they are; the second and later names of a list stand in for one that is missing
// (another firmware, or a computer running the tests).
var fontFiles = map[string][]string{
	"s":   {"Bookerly-Regular.ttf", "DejaVuSerif.ttf", "LiberationSerif-Regular.ttf"},
	"sb":  {"Bookerly-Bold.ttf", "DejaVuSerif-Bold.ttf", "LiberationSerif-Bold.ttf"},
	"si":  {"Bookerly-Italic.ttf", "DejaVuSerif-Italic.ttf", "LiberationSerif-Italic.ttf"},
	"sbi": {"Bookerly-BoldItalic.ttf", "DejaVuSerif-BoldItalic.ttf", "LiberationSerif-BoldItalic.ttf"},
	"u":   {"Amazon-Ember-Regular.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"},
	"ub":  {"Amazon-Ember-Bold.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"},
	"m":   {"KindleBlackboxRegular.ttf", "DejaVuSansMono.ttf", "LiberationMono-Regular.ttf"},
	"mb":  {"KindleBlackboxBold.ttf", "DejaVuSansMono-Bold.ttf", "LiberationMono-Bold.ttf"},
}

// Fonts asked for a character the text's own font lacks.
var fallbackFiles = []string{"Kindle_Symbol.ttf", "code2000.ttf", "STSongMedium.ttf", "TBMinchoMedium_213.ttf", "NotoSansKR-Regular.otf", "DejaVuSans.ttf"}

type glyph struct {
	mask     *image.Alpha
	off      image.Point // from the pen on the baseline to the mask's corner
	advance  fixed.Int26_6
	fallback bool
}
type glyphKey struct {
	st style
	r  rune
}
type fontSet struct {
	mu     sync.Mutex
	dirs   []string
	parsed map[string]*sfnt.Font
	faces  map[string]font.Face
	glyphs map[glyphKey]*glyph
	buf    sfnt.Buffer
}

func newFonts(dirs ...string) *fontSet {
	return &fontSet{dirs: dirs, parsed: map[string]*sfnt.Font{}, faces: map[string]font.Face{}, glyphs: map[glyphKey]*glyph{}}
}

func (f *fontSet) load(name string) *sfnt.Font {
	if p, ok := f.parsed[name]; ok {
		return p
	}
	var p *sfnt.Font
	for _, d := range f.dirs {
		file, err := os.Open(filepath.Join(d, name))
		if err != nil {
			continue
		}
		// Read as needed rather than held: the Chinese and Japanese fonts are many megabytes.
		if p, err = opentype.ParseReaderAt(file); err == nil {
			break
		}
		file.Close()
	}
	f.parsed[name] = p
	return p
}

func (f *fontSet) face(name string, size int) font.Face {
	key := name + ":" + strconv.Itoa(size)
	if fc, ok := f.faces[key]; ok {
		return fc
	}
	var fc font.Face
	if p := f.load(name); p != nil {
		fc, _ = opentype.NewFace(p, &opentype.FaceOptions{Size: float64(size), DPI: 72, Hinting: font.HintingNone})
	}
	f.faces[key] = fc
	return fc
}

func (f *fontSet) names(st style) []string {
	k := string(st.fam)
	if st.b {
		k += "b"
	}
	if st.i && st.fam == 's' {
		k += "i"
	}
	return append(append([]string{}, fontFiles[k]...), fallbackFiles...)
}

func (f *fontSet) glyph(st style, r rune) *glyph {
	if g, ok := f.glyphs[glyphKey{st, r}]; ok {
		return g
	}
	if len(f.glyphs) > 6000 {
		clear(f.glyphs)
	}
	g := &glyph{}
	for n, name := range f.names(st) {
		p := f.load(name)
		if p == nil {
			continue
		}
		if ix, err := p.GlyphIndex(&f.buf, r); err != nil || ix == 0 {
			continue
		}
		fc := f.face(name, st.size)
		if fc == nil {
			continue
		}
		dr, mask, mp, adv, ok := fc.Glyph(fixed.Point26_6{}, r)
		if !ok {
			continue
		}
		g.advance, g.off, g.fallback = adv, dr.Min, n > 0
		if a, isAlpha := mask.(*image.Alpha); isAlpha && !dr.Empty() {
			cp := image.NewAlpha(image.Rect(0, 0, dr.Dx(), dr.Dy()))
			for y := 0; y < dr.Dy(); y++ {
				o := a.PixOffset(mp.X, mp.Y+y)
				copy(cp.Pix[y*cp.Stride:(y+1)*cp.Stride], a.Pix[o:o+dr.Dx()])
			}
			g.mask = cp
		}
		break
	}
	f.glyphs[glyphKey{st, r}] = g
	return g
}

func (f *fontSet) kern(st style, a, b rune) fixed.Int26_6 {
	for _, name := range f.names(st)[:3] {
		if fc := f.face(name, st.size); fc != nil {
			return fc.Kern(a, b)
		}
	}
	return 0
}

// width of a piece of text, in pixels.
func (f *fontSet) width(st style, s string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	var x fixed.Int26_6
	prev := rune(-1)
	for _, r := range s {
		if prev >= 0 {
			x += f.kern(st, prev, r)
		}
		x += f.glyph(st, r).advance
		prev = r
	}
	return x.Ceil()
}

// text draws s with its baseline at y.
func (f *fontSet) text(c *canvas, st style, s string, x, y int, v uint8) {
	f.mu.Lock()
	defer f.mu.Unlock()
	pen := fixed.I(x)
	prev := rune(-1)
	for _, r := range s {
		if prev >= 0 {
			pen += f.kern(st, prev, r)
		}
		g := f.glyph(st, r)
		if g.mask != nil {
			c.blend(g.mask, image.Pt(pen.Round()+g.off.X, y+g.off.Y), v)
		}
		pen += g.advance
		prev = r
	}
}

// clip shortens s with "…" to fit in w pixels.
func (f *fontSet) clip(st style, s string, w int) string {
	if f.width(st, s) <= w {
		return s
	}
	rs := []rune(s)
	for len(rs) > 1 && f.width(st, string(rs)+"…") > w {
		rs = rs[:len(rs)-1]
	}
	return string(rs) + "…"
}

// grayPixel is a colour as a grey, flattened onto white.
func grayPixel(c color.Color) uint8 {
	r, g, b, a := c.RGBA()
	y := (299*r + 587*g + 114*b) / 1000
	return uint8((y + (0xffff - a)) >> 8)
}
