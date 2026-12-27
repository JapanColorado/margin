package main

import (
	"image"
	"math"
	"slices"
	"strconv"
	"strings"
)

// A question's drawing (web/src/components/FigureView.tsx and drawing.ts, in greys): axes, curves, shaded areas and
// marked points, and answering on it. Curves are told apart by their dashes, and named at their ends.

type plot struct {
	l, t, w, h float64
	f          *figure
}

func (p plot) x(v float64) float64  { return p.l + (v-p.f.X.Min)/(p.f.X.Max-p.f.X.Min)*p.w }
func (p plot) y(v float64) float64  { return p.t + (1-(v-p.f.Y.Min)/(p.f.Y.Max-p.f.Y.Min))*p.h }
func (p plot) fx(x float64) float64 { return p.f.X.Min + (x-p.l)/p.w*(p.f.X.Max-p.f.X.Min) }
func (p plot) fy(y float64) float64 { return p.f.Y.Min + (1-(y-p.t)/p.h)*(p.f.Y.Max-p.f.Y.Min) }

func ticks(lo, hi float64, n int) []float64 {
	raw := (hi - lo) / float64(n)
	if !(raw > 0) {
		return []float64{lo}
	}
	step := math.Pow(10, math.Floor(math.Log10(raw)))
	if k := raw / step; k >= 5 {
		step *= 5
	} else if k >= 2 {
		step *= 2
	}
	var out []float64
	for i := math.Ceil(lo/step - 1e-9); i*step <= hi+step*1e-9; i++ {
		out = append(out, i*step+0) // never -0
	}
	return out
}

// num shows a number as the web app does: up to n significant figures.
func num(v float64, n int) string {
	if v == math.Trunc(v) && math.Abs(v) < 1e9 {
		return strconv.FormatFloat(v, 'f', -1, 64)
	}
	if a := math.Abs(v); a < 1e-4 || a >= 1e7 {
		return strconv.FormatFloat(v, 'e', max(1, n-1), 64)
	}
	r, _ := strconv.ParseFloat(strconv.FormatFloat(v, 'g', n, 64), 64)
	return strconv.FormatFloat(r, 'f', -1, 64)
}

var dashes = [][]float64{nil, {26, 12}, {6, 10}, {30, 10, 6, 10}}

func (c *canvas) strokeLine(pts []point, w float64, dash []float64, v uint8, clip image.Rectangle) {
	k, left, on := 0, math.Inf(1), true
	if len(dash) > 0 {
		left = dash[0]
	}
	for i := 1; i < len(pts); i++ {
		a, b := pts[i-1], pts[i]
		l := math.Hypot(b.x-a.x, b.y-a.y)
		for at := 0.0; at < l; {
			step := math.Min(left, l-at)
			if on {
				p := &path{}
				p.line(point{a.x + (b.x-a.x)*at/l, a.y + (b.y-a.y)*at/l}, point{a.x + (b.x-a.x)*(at+step)/l, a.y + (b.y-a.y)*(at+step)/l}, w)
				c.draw(p, v, 1, clip)
			}
			at += step
			if left -= step; left <= 0 {
				k, on = k+1, !on
				left = dash[k%len(dash)]
			}
		}
	}
}

// marked: how a mark of the drawing stands. on: chosen; right, wrong: after the answer.
func markState(id string, chosen, right []string, revealed bool) string {
	switch {
	case revealed && slices.Contains(right, id):
		return "right"
	case revealed && slices.Contains(chosen, id):
		return "wrong"
	case slices.Contains(chosen, id):
		return "on"
	}
	return ""
}

// figure adds a drawing to the flow. pick is called with the answer as it becomes; nil when it is only shown.
func (f *flow) figure(fig *figure, spec *graphSpec, ans *graphAnswer, rev *graphReveal, pick func(graphAnswer)) {
	mode := ""
	if spec != nil {
		mode = spec.Mode
	}
	if ans == nil {
		ans = &graphAnswer{}
	}
	shown, revealed := fig, rev != nil
	if revealed && rev.After != nil {
		shown = rev.After
	}
	chosen, right := ans.Marks, []string(nil)
	if mode == "shift" {
		chosen = nil
		if ans.Curve != "" {
			chosen = []string{ans.Curve}
		}
	}
	if revealed {
		right = rev.Correct.Marks
		if mode == "shift" {
			right = []string{rev.Correct.Curve}
		}
	}
	h := min(f.w*62/100, 1000)
	ts := style{fam: 'u', size: 34}
	yt, xt := ticks(shown.Y.Min, shown.Y.Max, 5), ticks(shown.X.Min, shown.X.Max, 6)
	left := 40
	for _, t := range yt {
		left = max(left, f.fonts.width(ts, num(t, 3)))
	}
	p := plot{l: float64(left + 30), t: 70, f: shown}
	p.w, p.h = float64(f.w)-p.l-190, float64(h)-p.t-120
	how := map[string]string{"regions": "Tap every shaded area that answers it.", "point": "Tap the point that answers it.", "curve": "Tap the curve that answers it.", "shift": "Tap the curve that moves, then which way.", "place": "Tap where the point belongs."}[mode]
	if pick != nil && how != "" {
		f.say(how, style{fam: 'u', i: true, size: 38}, false)
		f.gap(16)
		f.keepLast()
	}
	r := row{h: h, keep: mode != "", draw: func(c *canvas, ox, oy int) {
		q := p
		q.l, q.t = p.l+float64(ox), p.t+float64(oy)
		clip := image.Rect(int(q.l), int(q.t), int(q.l+q.w)+1, int(q.t+q.h)+1)
		for _, t := range yt {
			y := int(q.y(t))
			c.fill(int(q.l), y, int(q.w), 2, light)
			s := num(t, 3)
			f.fonts.text(c, ts, s, int(q.l)-14-f.fonts.width(ts, s), y+12, black)
		}
		for _, t := range xt {
			x := int(q.x(t))
			c.fill(x, int(q.t+q.h), 2, 12, black)
			s := num(t, 3)
			f.fonts.text(c, ts, s, x-f.fonts.width(ts, s)/2, int(q.t+q.h)+46, black)
		}
		f.fonts.text(c, ts, f.fonts.clip(ts, shown.Y.Label, f.w-20), ox, oy+36, black)
		xl := f.fonts.clip(ts, shown.X.Label, int(q.w))
		f.fonts.text(c, ts, xl, int(q.l+q.w/2)-f.fonts.width(ts, xl)/2, int(q.t+q.h)+100, black)

		for _, g := range shown.Regions {
			st := ""
			if mode == "regions" {
				st = markState(g.ID, chosen, right, revealed)
			}
			var pts []point
			for _, v := range g.Polygon {
				pts = append(pts, point{q.x(v[0]), q.y(v[1])})
			}
			if len(pts) < 3 {
				continue
			}
			a := &path{}
			a.poly(pts...)
			c.draw(a, map[string]uint8{"": pale - 14, "on": mid, "right": mid, "wrong": pale}[st], 1, clip)
			edge, w := uint8(mid), 2.0
			if st != "" {
				edge, w = black, 6
			}
			var dash []float64
			if st == "wrong" {
				dash = dashes[1]
			}
			c.strokeLine(append(pts, pts[0]), w, dash, edge, clip)
		}
		for i, g := range shown.Curves {
			st := ""
			if mode == "curve" || mode == "shift" {
				st = markState(g.ID, chosen, right, revealed)
			}
			var pts []point
			for _, v := range g.Points {
				pts = append(pts, point{q.x(v[0]), q.y(v[1])})
			}
			dash := dashes[0]
			if g.Style == "dashed" {
				dash = dashes[1]
			}
			tone := []uint8{black, dark, black, dark}[i%4]
			if st != "" {
				c.strokeLine(pts, 26, map[string][]float64{"wrong": {30, 24}}[st], light-25, clip)
			}
			c.strokeLine(pts, map[bool]float64{true: 9, false: 5}[st != ""], dash, tone, clip)
		}
		c.frame(int(q.l), int(q.t), int(q.w)+2, int(q.h)+2, 3, black)
		// Each curve's name beside where it leaves the plot, moved apart where two would meet.
		type tag struct {
			s string
			y int
		}
		var tags []tag
		for _, g := range shown.Curves {
			for i := len(g.Points) - 1; i >= 0; i-- {
				if x, y := g.Points[i][0], g.Points[i][1]; x >= shown.X.Min && x <= shown.X.Max && y >= shown.Y.Min && y <= shown.Y.Max {
					tags = append(tags, tag{g.Label, int(q.y(y))})
					break
				}
			}
		}
		slices.SortFunc(tags, func(a, b tag) int { return a.y - b.y })
		for i, t := range tags {
			if i > 0 && t.y < tags[i-1].y+40 {
				tags[i].y = tags[i-1].y + 40
			}
			f.fonts.text(c, ts, f.fonts.clip(ts, t.s, 175), int(q.l+q.w)+14, tags[i].y+12, black)
		}
		backed := func(st style, s string, x, y int) {
			w := f.fonts.width(st, s)
			c.fill(x-6, y-st.size, w+12, st.size+12, white)
			f.fonts.text(c, st, s, x, y, black)
		}
		for _, g := range shown.Regions {
			b := &path{}
			for _, v := range g.Polygon {
				b.add('L', point{q.x(v[0]), q.y(v[1])})
			}
			s := style{fam: 'u', b: true, size: 36}
			mx, my := middle(g.Polygon)
			backed(s, g.Label, int(q.x(mx))-f.fonts.width(s, g.Label)/2, int(q.y(my))+13)
		}
		dot := func(x, y, r float64, v uint8) {
			a := &path{}
			a.circle(point{x, y}, r)
			c.draw(a, v, 1, image.Rectangle{})
		}
		for _, g := range shown.Points {
			x, y := q.x(g.X), q.y(g.Y)
			st := ""
			if mode == "point" {
				st = markState(g.ID, chosen, right, revealed)
			}
			if st != "" {
				dot(x, y, 28, black)
				dot(x, y, 21, white)
			}
			dot(x, y, 11, black)
			lx, ly := int(x)+24, int(y)-18
			if w := f.fonts.width(ts, g.Label); lx+w > int(q.l+q.w) {
				lx = int(x) - 24 - w
			}
			backed(ts, g.Label, lx, ly)
		}
		if mode == "place" {
			if ans.X != nil && ans.Y != nil {
				x, y := q.x(*ans.X), q.y(*ans.Y)
				c.strokeLine([]point{{q.l, y}, {x, y}, {x, q.t + q.h}}, 3, dashes[2], black, clip)
				dot(x, y, 16, black)
				if revealed {
					dot(x, y, 9, white)
				}
			}
			if revealed && rev.Correct.X != nil && rev.Correct.Y != nil {
				x, y := q.x(*rev.Correct.X), q.y(*rev.Correct.Y)
				dot(x, y, 30, black)
				dot(x, y, 23, white)
				dot(x, y, 12, black)
			}
		}
	}}
	if pick != nil {
		r.hits = []hit{{image.Rect(0, 0, f.w, h), func(x, y int) {
			fx, fy := float64(x), float64(y)
			switch mode {
			case "place":
				if fx > p.l-40 && fx < p.l+p.w+40 && fy > p.t-40 && fy < p.t+p.h+40 {
					vx, vy := snap(p.fx(fx), fig.X), snap(p.fy(fy), fig.Y)
					pick(graphAnswer{X: &vx, Y: &vy})
				}
			default:
				if id := p.hit(mode, fx, fy); id != "" {
					pick(choose(mode, id, *ans, fig))
				}
			}
		}, "figure"}}
	}
	f.add(r)
	if mode == "" || mode == "place" {
		if mode == "place" {
			f.gap(10)
			var say []string
			if ans.X != nil && ans.Y != nil {
				say = append(say, "Your point: "+fig.X.Label+" "+num(*ans.X, 5)+", "+fig.Y.Label+" "+num(*ans.Y, 5)+".")
			} else if !revealed {
				say = append(say, "No point placed yet.")
			}
			if revealed && rev.Correct.X != nil && rev.Correct.Y != nil {
				say = append(say, "Where it belongs: "+fig.X.Label+" "+num(*rev.Correct.X, 5)+", "+fig.Y.Label+" "+num(*rev.Correct.Y, 5)+".")
			}
			f.say(strings.Join(say, " "), style{fam: 'u', size: 38}, false)
		}
		return
	}
	// The same marks as buttons, for a tap that misses.
	f.gap(12)
	f.keepLast()
	var ids, names []string
	switch mode {
	case "regions":
		for _, g := range fig.Regions {
			ids, names = append(ids, g.ID), append(names, g.Label)
		}
	case "point":
		for _, g := range fig.Points {
			ids, names = append(ids, g.ID), append(names, g.Label)
		}
	default:
		for _, g := range fig.Curves {
			ids, names = append(ids, g.ID), append(names, g.Label)
		}
	}
	var bs []button
	for i, id := range ids {
		b := button{label: names[i]}
		switch markState(id, chosen, right, revealed) {
		case "on":
			b.on = true
		case "right":
			b.label, b.on = "✓ "+b.label, true
		case "wrong":
			b.label = "✗ " + b.label
		}
		if pick != nil {
			b.do = func() { pick(choose(mode, id, *ans, fig)) }
		}
		bs = append(bs, b)
	}
	f.buttons(bs, false)
	if mode == "shift" {
		f.gap(12)
		f.keepLast()
		bs = nil
		word := map[string]string{"left": "← Left", "right": "Right →", "up": "↑ Up", "down": "↓ Down"}
		for _, d := range spec.Directions {
			b := button{label: word[d], on: ans.Direction == d}
			if revealed {
				b.on = rev.Correct.Direction == d
				if b.on {
					b.label = "✓ " + b.label
				} else if ans.Direction == d {
					b.label = "✗ " + b.label
				}
			}
			if pick != nil {
				b.do = func() { a := *ans; a.Direction = d; pick(a) }
			}
			bs = append(bs, b)
		}
		f.buttons(bs, false)
	}
}

func choose(mode, id string, a graphAnswer, fig *figure) graphAnswer {
	switch mode {
	case "regions":
		var out []string
		for _, r := range fig.Regions {
			if slices.Contains(a.Marks, r.ID) != (r.ID == id) {
				out = append(out, r.ID)
			}
		}
		return graphAnswer{Marks: out}
	case "shift":
		return graphAnswer{Curve: id, Direction: a.Direction}
	}
	return graphAnswer{Marks: []string{id}}
}

func (a *graphAnswer) marked(mode string) bool {
	if a == nil {
		return false
	}
	switch mode {
	case "regions":
		return len(a.Marks) > 0
	case "shift":
		return a.Curve != "" && a.Direction != ""
	case "place":
		return a.X != nil && a.Y != nil
	}
	return len(a.Marks) == 1
}

// hit is the mark under a tap.
func (p plot) hit(mode string, x, y float64) string {
	best, id := math.Inf(1), ""
	switch mode {
	case "regions":
		for _, r := range p.f.Regions {
			if a := area(r.Polygon); inside(p.fx(x), p.fy(y), r.Polygon) && a < best {
				best, id = a, r.ID
			}
		}
	case "point":
		best = 90
		for _, q := range p.f.Points {
			if d := math.Hypot(p.x(q.X)-x, p.y(q.Y)-y); d < best {
				best, id = d, q.ID
			}
		}
	case "curve", "shift":
		best = 70
		for _, c := range p.f.Curves {
			for i := 1; i < len(c.Points); i++ {
				ax, ay, bx, by := p.x(c.Points[i-1][0]), p.y(c.Points[i-1][1]), p.x(c.Points[i][0]), p.y(c.Points[i][1])
				t := 0.0
				if l := (bx-ax)*(bx-ax) + (by-ay)*(by-ay); l > 0 {
					t = math.Max(0, math.Min(1, ((x-ax)*(bx-ax)+(y-ay)*(by-ay))/l))
				}
				if d := math.Hypot(ax+t*(bx-ax)-x, ay+t*(by-ay)-y); d < best {
					best, id = d, c.ID
				}
			}
		}
	}
	return id
}

// snap a tapped coordinate as snapToAxis (web/src/components/drawing.ts): to a tenth of the space between ticks.
func snap(v float64, a figAxis) float64 {
	space := (a.Max - a.Min) / 5
	if t := ticks(a.Min, a.Max, 5); len(t) > 1 {
		space = t[1] - t[0]
	}
	if space == 0 {
		space = 1
	}
	v = math.Round(math.Max(a.Min, math.Min(a.Max, v))/(space/10)) * (space / 10)
	r, _ := strconv.ParseFloat(strconv.FormatFloat(v, 'g', 12, 64), 64)
	return r
}

func area(p [][2]float64) float64 {
	s := 0.0
	for i := range p {
		j := (i + 1) % len(p)
		s += p[i][0]*p[j][1] - p[j][0]*p[i][1]
	}
	return math.Abs(s) / 2
}

func inside(x, y float64, p [][2]float64) bool {
	in := false
	for i, j := 0, len(p)-1; i < len(p); j, i = i, i+1 {
		if (p[i][1] > y) != (p[j][1] > y) && x < (p[j][0]-p[i][0])*(y-p[i][1])/(p[j][1]-p[i][1])+p[i][0] {
			in = !in
		}
	}
	return in
}

// middle of an area: its centre of mass, or its corners' mean when that falls outside it.
func middle(p [][2]float64) (float64, float64) {
	var a, cx, cy, mx, my float64
	for i := range p {
		j := (i + 1) % len(p)
		k := p[i][0]*p[j][1] - p[j][0]*p[i][1]
		a += k
		cx += (p[i][0] + p[j][0]) * k
		cy += (p[i][1] + p[j][1]) * k
		mx += p[i][0] / float64(len(p))
		my += p[i][1] / float64(len(p))
	}
	if a != 0 && inside(cx/(3*a), cy/(3*a), p) {
		return cx / (3 * a), cy / (3 * a)
	}
	return mx, my
}
