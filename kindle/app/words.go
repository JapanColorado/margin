package main

import (
	"image"
	"regexp"
	"strings"
	"sync"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// The book's words on the page, tied to the book's text. A note or a chat's passage is kept as a place in a block's
// Markdown (src/margin/anchors.py); here each word laid out is found in that Markdown, so that what is highlighted
// anywhere shows on it. Both sides are compared as anchors.py compares them: lower-case letters and digits alone,
// Greek letters spelled out, LaTeX commands dropped unless they print as a word.

type word struct {
	r          image.Rectangle // within its row
	block, n   int             // its block of the unit, and its place in it
	text       string
	space      bool // white space before it
	page       int
	start, end int // in the block's Markdown, in characters; -1 when not found
}

type wordKey struct{ block, n int }

func (w *word) key() wordKey { return wordKey{w.block, w.n} }

var greek = map[rune]string{
	'α': "alpha", 'β': "beta", 'γ': "gamma", 'δ': "delta", 'ε': "epsilon", 'ϵ': "epsilon", 'ζ': "zeta", 'η': "eta", 'θ': "theta", 'ϑ': "theta",
	'ι': "iota", 'κ': "kappa", 'λ': "lambda", 'μ': "mu", 'µ': "mu", 'ν': "nu", 'ξ': "xi", 'ο': "omicron", 'π': "pi", 'ϖ': "pi", 'ρ': "rho", 'ϱ': "rho",
	'σ': "sigma", 'ς': "sigma", 'τ': "tau", 'υ': "upsilon", 'φ': "phi", 'ϕ': "phi", 'χ': "chi", 'ψ': "psi", 'ω': "omega",
}

var texWords = func() map[string]string {
	m := map[string]string{"varepsilon": "epsilon", "vartheta": "theta", "varpi": "pi", "varrho": "rho", "varsigma": "sigma", "varphi": "phi"}
	for _, w := range greek {
		m[w] = w
	}
	for _, w := range strings.Fields("ln log exp sin cos tan max min lim sup inf det arg") {
		m[w] = w
	}
	return m
}()

var token = regexp.MustCompile(`(?s)\\([A-Za-z]+)|\]\([^)\s]*\)|</?[A-Za-z][A-Za-z0-9]*(?:\s[^<>\n]{0,200})?/?>|.`)

// reduce gives the text reduced, and for each of its bytes the characters of the text its token spans.
func reduce(text string) (string, []int, []int) {
	var out strings.Builder
	var starts, ends []int
	at := 0 // in characters
	for _, m := range token.FindAllStringSubmatchIndex(text, -1) {
		tok := text[m[0]:m[1]]
		n := len([]rune(tok))
		s := ""
		if m[2] >= 0 {
			name := text[m[2]:m[3]]
			if s = texWords[name]; s == "" {
				s = texWords[strings.ToLower(name)]
			}
		} else if n == 1 {
			for _, r := range strings.ToLower(norm.NFKD.String(tok)) {
				if g := greek[r]; g != "" {
					s += g
				} else if unicode.IsLetter(r) || unicode.IsNumber(r) {
					s += string(r)
				}
			}
		}
		out.WriteString(s)
		for range len(s) {
			starts, ends = append(starts, at), append(ends, at+n)
		}
		at += n
	}
	return out.String(), starts, ends
}

var reductions sync.Map // of the blocks shown, since a page is laid out anew at every tap

// tracker follows one block's text as its words are laid out.
type tracker struct {
	block, page  int
	red          string
	starts, ends []int
	at, n        int
}

func newTracker(b *unitBlock) *tracker {
	t := &tracker{block: b.I}
	if b.Page != nil {
		t.page = *b.Page
	}
	type red struct {
		s            string
		starts, ends []int
	}
	r, ok := reductions.Load(b.MD)
	if !ok {
		s, starts, ends := reduce(b.MD)
		r = red{s, starts, ends}
		reductions.Store(b.MD, r)
	}
	t.red, t.starts, t.ends = r.(red).s, r.(red).starts, r.(red).ends
	return t
}

// words are a line's, in the order they are read; y and h are the line's within its row.
func (t *tracker) words(l line, off, y, h int) []word {
	if t == nil {
		return nil
	}
	var out []word
	for i, a := range l.atoms {
		if a.src == "" {
			continue
		}
		w := word{r: image.Rect(off+l.xs[i], y, off+l.xs[i]+a.w, y+h), block: t.block, n: t.n, text: a.src, space: a.space && !a.tight || a.brk, page: t.page, start: -1, end: -1}
		t.n++
		if red, _, _ := reduce(a.src); red != "" {
			// It is next, or a little further on, past what is not shown (a list's number, a link's address).
			near := 12
			if len(red) > 3 {
				near = 400
			}
			if k := strings.Index(t.red[t.at:min(len(t.red), t.at+near+len(red))], red); k >= 0 {
				t.at += k
				w.start, w.end = t.starts[t.at], t.ends[t.at+len(red)-1]
				t.at += len(red)
			}
		}
		out = append(out, w)
	}
	return out
}

// span is a stretch of a unit's text: a note, or a passage a chat asked about.
type span struct {
	StartBlock  *int `json:"start_block"`
	StartOffset *int `json:"start_offset"`
	EndBlock    *int `json:"end_block"`
	EndOffset   *int `json:"end_offset"`
}

func (s *span) holds(w *word) bool {
	if s.StartBlock == nil || s.EndBlock == nil || w.start < 0 || w.block < *s.StartBlock || w.block > *s.EndBlock {
		return false
	}
	if s.StartOffset != nil && w.block == *s.StartBlock && w.end <= *s.StartOffset {
		return false
	}
	return !(s.EndOffset != nil && w.block == *s.EndBlock && w.start >= *s.EndOffset)
}

const contextChars = 120 // of text sent before and after a quotation (anchors.CONTEXT_CHARS)

// passage is what is quoted of the words from a to b (their places in ws), with what stands around it.
func passage(ws []*word, a, b int) (quote, before, after string) {
	join := func(ws []*word) string {
		var s strings.Builder
		for i, w := range ws {
			if i > 0 && (w.space || w.block != ws[i-1].block) {
				s.WriteByte(' ')
			}
			s.WriteString(w.text)
		}
		return s.String()
	}
	quote = join(ws[a : b+1])
	x, y := []rune(join(ws[max(0, a-60):a])), []rune(join(ws[b+1:min(len(ws), b+61)]))
	return quote, string(x[max(0, len(x)-contextChars):]), string(y[:min(len(y), contextChars)])
}
