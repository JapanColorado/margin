package main

import (
	"fmt"
	"math"
	"math/rand/v2"
	"regexp"
	"strings"
	"time"
)

// A question: the Reader's stops and Practice's problems (web/src/components/answer.tsx, reader/Question.tsx), and
// Practice's cards (practice/CardAnswer.tsx).

const letters = "ABCDEFGHIJKLMNOP"

type answering struct {
	field  field
	choice *int
	graph  *graphAnswer
	sure   int // 0: not said yet
	from   time.Time
	order  []int // a card's choices as drawn
	tf     *bool
}

func newAnswering() *answering { return &answering{from: time.Now()} }

func (s *answering) ms() int { return int(min(time.Since(s.from), 30*time.Minute).Milliseconds()) }

var sureNames = []string{"Unsure", "Fairly sure", "Certain"}

// sureness is "How sure are you?" and its three taps.
func (a *app) sureness(f *flow, s *answering) {
	f.gap(40)
	f.label("How sure are you?")
	var bs []button
	for i, n := range sureNames {
		b := button{label: n, on: s.sure == i+1, do: func() { s.sure = i + 1; a.render() }}
		if i < len(a.levels) {
			b.sub = fmt.Sprintf("~%.0f%%", a.levels[i]*100)
		}
		bs = append(bs, b)
	}
	f.buttons(bs, true)
}

// prompt is a problem's text and drawings. drawn: its own drawing is set with the answer (a graph question's).
func (a *app) prompt(f *flow, it *item) {
	f.md(it.Setup, mdOpts{})
	for _, b := range it.BookFigures {
		if img := f.image(fmt.Sprintf("/api/reader/units/%d/figures/%d", b.UnitID, b.Block)); img != nil {
			f.gap(f.size / 2)
			f.picture(img, 1000, b.Label)
		}
	}
	if it.Figure != nil && it.Kind != "graph" {
		f.gap(f.size / 2)
		f.figure(it.Figure, nil, nil, nil, nil)
	}
	if it.Setup != "" {
		f.gap(f.size * 6 / 10)
	}
	f.md(it.Question, mdOpts{})
	f.gap(f.size * 7 / 10)
	f.keepLast()
}

// option is one choice in its box. state: on, right, wrong, dim, or nothing.
func (a *app) option(f *flow, letter, md string, html bool, state string, do func()) {
	line, tone := 3, uint8(mid)
	switch state {
	case "on", "right":
		line, tone = 6, black
	}
	mark := map[string]string{"right": "✓", "wrong": "✗"}[state]
	f.box("option "+letter, 24, 90, line, tone, do, func(in *flow) { in.md(md, mdOpts{html: html}) }, func(c *canvas, x, y, h int) {
		st := style{fam: 'u', b: true, size: 42}
		s := letter
		if mark != "" {
			s = mark
		}
		ink := uint8(black)
		if state == "on" || state == "right" {
			p := &path{}
			p.circle(point{float64(x + 62), float64(y + h/2)}, 36)
			c.draw(p, black, 1, c.Rect)
			ink = white
		}
		f.fonts.text(c, st, s, x+62-f.fonts.width(st, s)/2, y+h/2+15, ink)
	})
	f.gap(16)
}

// ask sets a problem's answer controls; send posts an answer.
func (a *app) ask(f *flow, it *item, s *answering, send func(body map[string]any, label string)) {
	switch it.Kind {
	case "choice":
		for i, o := range it.Options {
			state := ""
			if s.choice != nil && *s.choice == i {
				state = "on"
			}
			a.option(f, letters[i%len(letters):i%len(letters)+1], o, false, state, func() { s.choice = &i; a.render() })
		}
	case "graph":
		if it.Figure != nil && it.Graph != nil {
			f.figure(it.Figure, it.Graph, s.graph, nil, func(g graphAnswer) { s.graph = &g; a.render() })
		}
	case "free":
		s.field.mode, s.field.hint, s.field.tall = "text", "Your answer", true
		a.fieldRow(f, &s.field)
	default:
		s.field.mode, s.field.hint = "number", "Your answer"
		if it.Answer != nil && it.Answer.Kind == "probability" {
			s.field.hint = "e.g. 0.25, 1/4 or 25%"
		}
		a.fieldRow(f, &s.field)
		if it.Answer != nil {
			if t := strings.Trim(strings.Join([]string{it.Answer.Unit, it.Answer.Hint}, " · "), " ·"); t != "" {
				f.gap(10)
				f.small(t)
			}
		}
	}
	f.mark("sure")
	a.sureness(f, s)
	f.gap(36)
	body := map[string]any{"confidence": s.sure, "latency_ms": s.ms()}
	ready := s.sure > 0
	switch it.Kind {
	case "choice":
		ready = ready && s.choice != nil
		body["choice_index"] = s.choice
	case "graph":
		ready = ready && it.Graph != nil && s.graph.marked(it.Graph.Mode)
		body["graph"] = s.graph
	default:
		t := strings.TrimSpace(s.field.text)
		ready = ready && t != ""
		body["text"] = t
	}
	label := "Checking…"
	if it.Kind == "free" {
		label = "Grading…"
	}
	check := button{label: "Check", primary: true}
	if ready {
		check.do = func() { send(body, label) }
	}
	var into *field
	if it.Kind != "choice" && it.Kind != "graph" && it.Kind != "free" {
		into = &s.field
	}
	f.buttons(append([]button{check, {label: "I have no idea", do: func() { send(map[string]any{"unknown": true, "latency_ms": s.ms()}, "Checking…") }}}, a.calcButton(it.BookID, it.Calculator, into)...), false)
}

func (a *app) fieldRow(f *flow, t *field) {
	f.mark("field")
	f.input(t, a.focus == t, func() { a.edit(t) })
}

// answered sets the learner's answer beside the right one.
func (a *app) answered(f *flow, it *item, s *answering, r *result) {
	switch it.Kind {
	case "choice":
		given := r.ChoiceIndex
		if given == nil && s != nil && !r.Unknown {
			given = s.choice
		}
		for i, o := range it.Options {
			state := "dim"
			if r.RightIndex != nil && *r.RightIndex == i {
				state = "right"
			} else if given != nil && *given == i {
				state = "wrong"
			}
			a.option(f, letters[i%len(letters):i%len(letters)+1], o, false, state, nil)
		}
	case "graph":
		if it.Figure != nil && it.Graph != nil && r.Graph != nil {
			var g *graphAnswer
			if s != nil && !r.Unknown {
				g = s.graph
			}
			f.figure(it.Figure, it.Graph, g, r.Graph, nil)
		}
	case "free":
		if s != nil && strings.TrimSpace(s.field.text) != "" {
			f.label("Your answer")
			f.say(strings.TrimSpace(s.field.text), style{fam: 'u', size: 42}, false)
		}
	default:
		given := ""
		if s != nil && s.field.text != "" && !r.Unknown {
			given = s.field.text
		} else if r.Value != nil {
			given = num(*r.Value, 6)
		}
		var t []string
		if given != "" {
			t = append(t, "Your answer: "+given)
		}
		if r.Exact != nil {
			t = append(t, "Exact: "+num(*r.Exact, 6))
		}
		if len(t) > 0 {
			f.say(strings.Join(t, " · "), style{fam: 'u', size: 42}, false)
		}
	}
}

func (f *flow) verdict(s string) { f.gap(30); f.say(s, style{fam: 'u', b: true, size: 50}, false) }

func (f *flow) part(label, md string, html bool) {
	if strings.TrimSpace(md) == "" {
		return
	}
	f.gap(30)
	f.label(label)
	f.md(md, mdOpts{html: html})
}

func (f *flow) rubric(points []rubricMark, wrong []string) {
	if len(points) > 0 {
		f.gap(30)
		f.label("Key points")
		for _, p := range points {
			mark := "–"
			if p.Met != nil {
				mark = map[bool]string{true: "✓", false: "✗"}[*p.Met]
			}
			f.box("", 4, 70, 0, 0, nil, func(in *flow) {
				in.md(p.Point, mdOpts{})
				if p.Note != "" {
					in.small(p.Note)
				}
			}, func(c *canvas, x, y, _ int) {
				f.fonts.text(c, style{fam: 'u', b: true, size: 42}, mark, x+10, y+f.size, black)
			})
			f.gap(12)
		}
	}
	if len(wrong) > 0 {
		f.gap(24)
		f.label("Wrong in your answer")
		for _, w := range wrong {
			f.say("• "+w, style{fam: 'u', size: 40}, false)
		}
	}
}

const passMark = 0.6

// graded is what came back for a problem in Practice.
func (a *app) graded(f *flow, it *item, r *result, scored *float64, score func(float64)) {
	if it.Kind != "free" || r.Unknown {
		switch {
		case r.Unknown:
			f.verdict("No answer given")
		case r.Correct != nil && *r.Correct:
			f.verdict("Correct")
		default:
			f.verdict("Not quite")
		}
		f.part("About this answer", r.Note, false)
		f.part("Working", r.Solution, false)
		return
	}
	switch {
	case scored != nil:
		f.verdict(fmt.Sprintf("Your score: %.0f%%", *scored*100))
	case r.Pending || r.Score == nil:
		f.verdict("Not graded")
	default:
		s := fmt.Sprintf("Score %.0f%%", *r.Score*100)
		if *r.Score >= passMark {
			s += ": counts as correct"
		} else {
			s += fmt.Sprintf(": below the %.0f%% pass mark", passMark*100)
		}
		f.verdict(s)
	}
	f.part("Feedback", r.Feedback, false)
	f.part("Model answer", r.Solution, false)
	f.rubric(r.Points, r.WrongClaims)
	if scored == nil {
		f.gap(36)
		if r.Pending {
			f.label("Score it yourself")
		} else {
			f.label("Not what you would say? Score it yourself")
		}
		var bs []button
		for _, v := range []float64{0, 0.25, 0.5, 0.75, 1} {
			bs = append(bs, button{label: fmt.Sprintf("%.0f%%", v*100), do: func() { score(v) }})
		}
		f.buttons(bs, true)
	}
}

// ---------- cards ----------

var (
	choiceLetters = regexp.MustCompile(`\b(?:[Oo]ptions?|[Cc]hoices?|[Aa]nswers?) \(?[A-E]\b|\b[A-E]\)?,? (?:and|or|&) \(?[A-E]\b`)
	choicePlaced  = regexp.MustCompile(`(?i)\b(?:of the above|of these|of those|of the others?|the above)\b`)
)

// choiceOrder mixes a card's choices for one showing (CardAnswer.tsx, choiceOrder): order[k] is the written index of the
// k-th drawn. Those that speak of the others stay in place, and nothing moves when one names another by its letter.
func choiceOrder(choices []string) []int {
	order := make([]int, len(choices))
	var free []int
	for i, c := range choices {
		order[i] = i
		if !choicePlaced.MatchString(c) {
			free = append(free, i)
		}
	}
	if choiceLetters.MatchString(strings.Join(choices, "\n")) {
		return order
	}
	for i, p := range rand.Perm(len(free)) {
		order[free[i]] = free[p]
	}
	return order
}

var autoGraded = map[string]bool{"choice": true, "truefalse": true, "calculation": true, "short_answer": true}
var ratingNames = []string{"", "Missed", "Shaky", "Got it", "Easy"}
var verdictNames = map[string]string{"correct": "Right", "partial": "Partly right", "incorrect": "Not quite"}

func (a *app) cardFace(f *flow, c *card, r *cardResult) {
	p := &c.Prompt
	recall := !autoGraded[p.Type]
	text := p.Question
	back, _ := "", 0
	if r != nil {
		back, _ = r.Answer.Answer.(string)
		if p.Type == "fill_in" || p.Type == "custom" {
			text = back
		}
	}
	f.md(text, mdOpts{html: p.HTML || p.Type == "custom", center: recall, size: f.size * 11 / 10})
	if p.Type == "image_labels" {
		if img := f.image(mediaPath(p.Image)); img != nil {
			shapes := p.Shapes
			if r != nil && r.Answer.Shapes != nil {
				shapes = r.Answer.Shapes
			}
			f.gap(30)
			f.labels(img, shapes, p.Active, r != nil)
			var names []string
			for _, s := range shapes {
				if r != nil && s.Ord == p.Active && s.Text != "" {
					names = append(names, s.Text)
				}
			}
			if len(names) > 0 {
				f.gap(20)
				f.say(strings.Join(names, ", "), style{fam: 's', b: true, size: f.size}, true)
			}
		}
	}
	if r != nil && (p.Type == "self_check" || p.Type == "both_ways") {
		f.gap(36)
		f.rule(mid)
		f.gap(36)
		f.md(back, mdOpts{html: p.HTML, center: true, size: f.size * 11 / 10})
	}
	f.gap(40)
}

// labels draws an image-label card's picture, with what is asked covered until the answer shows.
func (f *flow) labels(src *imageGray, shapes []cardShape, active int, showing bool) {
	img := fit(src, f.w, 1300)
	w, h := float64(img.Rect.Dx()), float64(img.Rect.Dy())
	f.add(row{h: int(h), draw: func(c *canvas, x, y int) {
		x += (f.w - int(w)) / 2
		c.image(img, x, y)
		for _, s := range shapes {
			mine := s.Ord == active
			if !mine && !s.Oi || s.Shape == "text" {
				continue
			}
			var pts []point
			at := func(px, py float64) point { return point{float64(x) + px*w, float64(y) + py*h} }
			switch {
			case s.Shape == "ellipse":
				rx, ry := s.Width/2, s.Height/2
				if s.Rx != nil {
					rx = *s.Rx
				}
				if s.Ry != nil {
					ry = *s.Ry
				}
				for t := 0.0; t < 2*math.Pi; t += math.Pi / 24 {
					pts = append(pts, at(s.Left+rx+rx*math.Cos(t), s.Top+ry+ry*math.Sin(t)))
				}
			case s.Shape == "polygon" && len(s.Points) > 2:
				for _, p := range s.Points {
					pts = append(pts, at(p[0], p[1]))
				}
			default:
				pts = []point{at(s.Left, s.Top), at(s.Left+s.Width, s.Top), at(s.Left+s.Width, s.Top+s.Height), at(s.Left, s.Top+s.Height)}
			}
			if !(mine && showing) {
				p := &path{}
				p.poly(pts...)
				c.draw(p, map[bool]uint8{true: dark, false: light}[mine], 1, c.Rect)
			}
			c.strokeLine(append(pts, pts[0]), map[bool]float64{true: 7, false: 3}[mine], nil, black, c.Rect)
		}
	}})
}

func mediaPath(name string) string {
	if name == "" || strings.HasPrefix(name, "/") {
		return name
	}
	return "/api/media/" + pathEscape(name)
}
