package main

import (
	"fmt"
	"strings"
)

// What to practise, and what may be done about a question: report it, or take its card out of practice.

type scope struct{ query, name string } // the zero scope is everything

type scopeView struct {
	a *app
	s *practiceScopes
}

func (v *scopeView) title() string { return "What to practise" }

func (a *app) chooseScope() {
	a.open("Loading…", false, func() (view, error) {
		s, err := call[practiceScopes](a.api, "GET", "/api/practice/scopes", nil)
		return &scopeView{a, s}, err
	})
}

func (v *scopeView) build(f *flow) {
	a := v.a
	line := func(depth int, name, query string, due, fresh int) {
		var state []string
		if due > 0 {
			state = append(state, itoa(due)+" due")
		}
		if fresh > 0 {
			state = append(state, itoa(fresh)+" new")
		}
		f.entry(strings.Repeat("    ", depth)+name, strings.Join(state, " · "), func() {
			a.scope = scope{query, name}
			for i, w := range a.stack { // in the place of the question it was opened from
				if _, ok := w.(*practice); ok {
					a.stack = append(a.stack[:i:i], v)
					break
				}
			}
			a.next(true)
		})
	}
	f.mark("all")
	line(0, "Everything", "", v.s.All.Due, v.s.All.New)
	if len(v.s.Books) > 0 {
		f.mark("books")
		f.gap(50)
		f.label("Books")
		for _, b := range v.s.Books {
			line(0, b.Title, "?book="+itoa(b.ID), b.Due, b.New)
			for _, c := range b.Chapters {
				if c.Due+c.New == 0 {
					continue
				}
				name := c.Title
				if c.Number != nil {
					name = itoa(*c.Number) + ". " + name
				}
				line(1, name, "?chapter="+itoa(c.ID), c.Due, c.New)
			}
		}
	}
	if len(v.s.Decks) > 0 {
		f.mark("decks")
		f.gap(50)
		f.label("Decks")
		for _, d := range v.s.Decks {
			line(d.Depth, d.Short, "?deck="+itoa(d.ID), d.Due, d.New)
		}
	}
}

// ---------- the question's own menu ----------

func (v *practice) menu() []button {
	a, n := v.a, v.p.Next
	var bs []button
	if n != nil && (n.Item != nil || n.Card != nil) {
		bs = append(bs, button{label: "Ask Claude", do: v.ask}, button{label: "Report error", do: v.report})
		if c := n.Card; c != nil {
			bs = append(bs, button{label: "Suspend card", do: func() {
				a.work("Saving…", func() (func(), error) {
					_, err := call[any](a.api, "PATCH", "/api/cards/"+itoa(c.ID), map[string]any{"suspended": true})
					return func() { a.next(true) }, err
				})
			}})
		}
	}
	return append(bs, button{label: "What to practise", do: a.chooseScope})
}

// ask opens the chat of this showing of the question. The server leaves the answer out until it is told that the
// question has been answered here.
func (v *practice) ask() {
	a, n := v.a, v.p.Next
	if v.chat == nil {
		q := chatQuestion{}
		start := map[string]any{}
		if n.Card != nil {
			q.CardID, q.Version = n.Card.ID, n.Card.Version
			start["card_id"] = n.Card.ID
		} else {
			q.ItemID = n.Item.ID
			start["item_id"] = n.Item.ID
		}
		v.chat = a.newChat(start)
		v.chat.question = func() *chatQuestion {
			now := q
			now.Answered = v.res != nil || v.card != nil
			return &now
		}
	}
	a.showChat(v.chat, false)
}

type reportView struct {
	a      *app
	path   string
	card   bool
	reason string
	field  field
}

func (v *practice) report() {
	r := &reportView{a: v.a, field: field{mode: "text", tall: true, hint: "Note (optional)"}}
	if c := v.p.Next.Card; c != nil {
		r.path, r.card = fmt.Sprintf("/api/cards/%d/report", c.ID), true
	} else {
		r.path = fmt.Sprintf("/api/items/%d/report", v.p.Next.Item.ID)
	}
	v.a.push(r)
}

func (v *reportView) title() string { return "Report error" }

var itemReasons = [][2]string{{"wrong_answer", "The answer is wrong"}, {"ambiguous", "The question is ambiguous"}, {"bad_figure", "The drawing does not match the question"},
	{"bad_explanation", "The explanation is wrong or misleading"}, {"off_topic", "Not about this concept"}, {"other", "Something else"}}
var cardReasons = [][2]string{{"wrong_answer", "The answer is wrong"}, {"unclear", "The question is unclear"}, {"typo", "A typo or formatting"}, {"other", "Something else"}}

func (v *reportView) build(f *flow) {
	a := v.a
	reasons, what := itemReasons, "Reporting a problem retires it."
	if v.card {
		reasons, what = cardReasons, "Reporting a card suspends it until you mark it fixed."
	}
	f.mark("why")
	f.small(what)
	f.gap(30)
	for i, r := range reasons {
		if i > 0 {
			f.gap(14)
		}
		f.buttons([]button{{label: r[1], on: v.reason == r[0], do: func() { v.reason = r[0]; a.render() }}}, true)
	}
	f.gap(36)
	a.fieldRow(f, &v.field)
	f.mark("send")
	f.gap(30)
	b := button{label: "Report", primary: true}
	if v.reason != "" {
		b.do = func() {
			body := map[string]any{"reason": v.reason}
			if t := strings.TrimSpace(v.field.text); t != "" {
				body["note"] = t
			}
			a.work("Sending…", func() (func(), error) {
				_, err := call[any](a.api, "POST", v.path, body)
				return func() { a.pop(); a.next(true) }, err
			})
		}
	}
	f.buttons([]button{b}, false)
}
