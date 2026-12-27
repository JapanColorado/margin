package main

import (
	"encoding/json"
	"image"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

// hold presses a place until it is a hold, drags to another and lets go.
func (r *rig) hold(from, to image.Point) {
	r.t.Helper()
	r.handle(event{"press", from.X, from.Y})
	for end := time.After(3 * time.Second); !r.held; { // the timers of earlier taps come first
		select {
		case f := <-r.todo:
			f()
		case <-end:
			r.t.Fatal("the hold was not noticed")
		}
	}
	r.handle(event{"move", to.X, to.Y})
	r.handle(event{"release", to.X, to.Y})
}

func centre(r image.Rectangle) image.Point { return r.Min.Add(r.Max).Div(2) }

func (r *rig) openSection() *reader {
	r.t.Helper()
	r.start()
	r.settle()
	r.must("Continue reading")
	return r.top().(*reader)
}

// words finds a run of n words of one block on the page.
func (r *rig) words(n int) (placedWord, placedWord) {
	r.t.Helper()
	for i := 4; i+n < len(r.placed); i++ {
		if a, b := r.placed[i], r.placed[i+n]; a.w.block == b.w.block {
			return a, b
		}
	}
	r.t.Fatal("no text on the page")
	return placedWord{}, placedWord{}
}

func TestReduce(t *testing.T) {
	for in, want := range map[string]string{
		"The *mean* of $\\varepsilon^2$":      "themeanofepsilon2",
		"ﬁnd ε² in [a link](http://x.y/z)":    "findepsilon2inalink",
		"$\\frac{a}{b}$ and \\sin x <b>é</b>": "abandsinxe",
	} {
		got, starts, ends := reduce(in)
		if got != want || len(starts) != len(got) || len(ends) != len(got) {
			t.Errorf("%q: %q, not %q", in, got, want)
		}
	}
	_, starts, ends := reduce("é ε")
	if starts[0] != 0 || ends[0] != 1 || starts[1] != 2 || ends[7] != 3 {
		t.Errorf("places are not in characters: %v %v", starts, ends)
	}
}

// The app reduces text as the server does (anchors.py): REDUCE=<file of JSON [text, reduced] pairs>, written from it.
func TestReduceAsServer(t *testing.T) {
	b, err := os.ReadFile(os.Getenv("REDUCE"))
	if err != nil {
		t.Skip("no REDUCE")
	}
	var pairs [][2]string
	if err := json.Unmarshal(b, &pairs); err != nil {
		t.Fatal(err)
	}
	for _, p := range pairs {
		if got, _, _ := reduce(p[0]); got != p[1] {
			t.Errorf("%q\n app    %q\n server %q", p[0], got, p[1])
		}
	}
	t.Log(len(pairs), "texts")
}

func TestWordsHavePlaces(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	v := r.openSection()
	n, lost := 0, 0
	for _, w := range r.lay(v) {
		for _, x := range w.words {
			if red, _, _ := reduce(x.text); red != "" {
				if n++; x.start < 0 {
					lost++
					t.Logf("not found in block %d: %q", x.block, x.text)
				}
			}
		}
	}
	if n < 50 || lost > 0 {
		t.Fatalf("%d of %d words have no place in the text", lost, n)
	}
}

func TestNotes(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	v := r.openSection()
	before := len(v.marks.Notes)
	a, b := r.words(6)
	r.hold(centre(a.r), centre(b.r))
	r.shot("chosen")
	p, ok := r.chosen(v)
	if !ok || !strings.Contains(p.Quote, a.w.text) || !strings.HasSuffix(p.Quote, b.w.text) || p.Before == "" || p.After == "" {
		t.Fatalf("chose %+v", p)
	}
	// Drawn backwards, it is the same passage; and a tap takes it one word on.
	r.must("Cancel")
	r.hold(centre(b.r), centre(a.r))
	if q, _ := r.chosen(v); q.Quote != p.Quote {
		t.Fatalf("backwards %q", q.Quote)
	}
	r.must("Highlight")
	r.shot("highlighted")
	if len(v.marks.Notes) != before+1 || r.sel != nil {
		t.Fatalf("%d notes", len(v.marks.Notes))
	}
	if !slices.Contains(r.names(), "mark") {
		t.Fatal("the highlight does not show")
	}
	n, on := &v.marks.Notes[before], []string{}
	for _, p := range r.placed {
		if n.holds(p.w) {
			on = append(on, p.w.text)
		}
	}
	if len(on) != 7 || on[0] != a.w.text || on[6] != b.w.text {
		t.Fatalf("marked %q", on)
	}
	// Write in it, go back without saving, and save.
	r.must("mark")
	r.must("field")
	r.typed("see also")
	r.shot("writing")
	r.must("key ENTER")
	r.must("back")
	r.shot("keep")
	r.must("Save")
	if n := v.marks.Notes[before]; n.Body != "see also" || r.top() != view(v) {
		t.Fatalf("saved %+v on %T", n, r.top())
	}
	r.shot("noted")
	r.must("menu")
	r.shot("menu")
	r.must("Notes")
	r.shot("notes")
	r.must("note")
	r.must("Open in the book")
	if _, ok := r.top().(*reader); !ok {
		t.Fatalf("on %T", r.top())
	}
	r.must("back")
	r.must("back")
	r.must("back")
	r.must("mark")
	r.must("Delete")
	r.must("Delete")
	if len(v.marks.Notes) != before {
		t.Fatalf("%d notes after deleting", len(v.marks.Notes))
	}
	// A short press is still a page turn, and a swipe too.
	was := r.app.n
	r.handle(event{"press", 1500, 2300})
	r.handle(event{"release", 1500, 2300})
	if len(r.pages) > 1 && r.app.n == was {
		t.Fatal("a tap no longer turns the page")
	}
}

func TestChatInReader(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	v := r.openSection()
	a, b := r.words(5)
	r.hold(centre(a.r), centre(b.r))
	r.must("Ask Claude")
	c := r.top().(*chatView)
	r.shot("ask")
	r.must("field")
	r.typed("why")
	r.must("key ENTER")
	r.must("Send")
	r.shot("reply")
	if c.c == nil || len(c.c.Messages) != 2 || c.c.Messages[1].Role != "assistant" || len(c.c.Messages[0].Passages) != 1 {
		t.Fatalf("%+v", c.c)
	}
	if len(c.draft) != 0 || c.field.text != "" || c.busy {
		t.Fatal("the message was not cleared")
	}
	r.must("back")
	if len(v.marks.Passages) == 0 {
		t.Fatal("the passage asked about is not marked")
	}
	r.shot("asked")
	// The next passage joins the same chat.
	r.must("menu")
	r.must("Ask Claude")
	if r.top() != view(c) || len(c.c.Messages) != 2 {
		t.Fatalf("on %T", r.top())
	}
	r.must("menu")
	r.must("This book's chats")
	r.shot("chats")
	r.must("back")
	r.must("menu")
	r.must("Delete chat")
	r.must("Delete")
	if r.top() != view(v) || r.app.chat != nil {
		t.Fatalf("on %T", r.top())
	}
}

func TestChatInPractice(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	r.start()
	r.settle()
	r.must("Start practice")
	v := r.top().(*practice)
	r.must("menu")
	r.shot("menu")
	r.must("Ask Claude")
	if q := v.chat.question(); q.Answered || q.CardID+q.ItemID == 0 {
		t.Fatalf("%+v", q)
	}
	if v.p.Next.Card != nil && v.chat.question().Version == "" {
		t.Fatal("the card's version is not named")
	}
	r.must("field")
	r.typed("hint")
	r.must("key ENTER")
	r.must("Send")
	r.shot("reply")
	r.must("back")
	if v.p.Next.Card != nil {
		v.card = &cardResult{}
	} else {
		v.res = &result{}
	}
	if !v.chat.question().Answered {
		t.Fatal("still sent as unanswered")
	}
}

func TestCalculator(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	r.start()
	r.settle()
	r.must("Start practice")
	var into field
	book := 1
	r.calculator(&book, "arithmetic", &into)
	for _, l := range []string{"2/15+1", "x=1/3", "3x^2", "7*6"} {
		r.typed2(l)
		r.must("key ENTER")
	}
	r.shot("calculator")
	if n := r.calcs[1].lines; len(n) != 4 || n[0].r.Frac == "" || n[2].r.Text != "0.333333333333" {
		t.Fatalf("%+v %s", n, r.calcs[1].err)
	}
	r.must("key fn")
	r.shot("functions")
	r.must("key diff(")
	r.must("key x")
	r.must("key 123")
	r.typed2("^2,x)")
	r.must("key ENTER")
	if !strings.Contains(r.calcs[1].err, "switched off") {
		t.Fatalf("derivatives work on an arithmetic question: %q", r.calcs[1].err)
	}
	r.shot("refused")
	r.must("Put in answer")
	if into.text != "42" || r.focus != nil {
		t.Fatalf("put %q", into.text)
	}
	if len(r.calcButton(&book, "none", nil)) != 0 {
		t.Fatal("offered where the question allows none")
	}
}

func (r *rig) typed2(s string) {
	r.t.Helper()
	for _, c := range s {
		r.must("key " + string(c))
	}
}

func TestPracticeOptions(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	r.start()
	r.settle()
	r.must("What to practise")
	r.shot("scopes")
	v := r.top().(*scopeView)
	if len(v.s.Books) == 0 || len(v.s.Decks) == 0 {
		t.Fatalf("%+v", v.s)
	}
	name := v.s.Decks[0].Short
	if !r.seek(strings.Repeat("    ", v.s.Decks[0].Depth) + name) {
		t.Fatalf("no deck: %q", r.names())
	}
	r.must(strings.Repeat("    ", v.s.Decks[0].Depth) + name)
	p, ok := r.top().(*practice)
	if !ok || !strings.HasPrefix(r.scope.query, "?deck=") || len(r.stack) != 2 {
		t.Fatalf("on %T with %+v, %d deep", r.top(), r.scope, len(r.stack))
	}
	if p.p.Next == nil || p.p.Next.Card == nil {
		t.Fatal("a deck gave no card")
	}
	first := p.p.Next.Card.ID
	r.must("menu")
	r.must("Report error")
	r.shot("report")
	r.must("The question is unclear")
	r.must("Report")
	p = r.top().(*practice)
	if len(r.stack) != 2 || p.p.Next != nil && p.p.Next.Card != nil && p.p.Next.Card.ID == first {
		t.Fatalf("still on card %d, %d deep", first, len(r.stack))
	}
	if p.p.Next != nil && p.p.Next.Card != nil {
		r.must("menu")
		r.must("Suspend card")
	}
	r.must("back")
	r.must("Start practice")
	if r.scope.query != "" {
		t.Fatal("Start practice is not everything")
	}
}
