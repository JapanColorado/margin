package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"image"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The app on a screen that is only a picture, against the web app's mock (build/mock.cjs, from `pixi run core`).
// SHOTS=<folder> keeps a picture of every page the walk shows; FONTS=<folder> uses other fonts (the Kindle's).

type rig struct {
	*app
	t     *testing.T
	scr   *memScreen
	shots string
	n     int
}

func fontDirs() []string {
	var out []string
	if d := os.Getenv("FONTS"); d != "" {
		out = append(out, d)
	}
	filepath.WalkDir("/usr/share/fonts", func(p string, d os.DirEntry, err error) error {
		if err == nil && d.IsDir() {
			out = append(out, p)
		}
		return nil
	})
	return out
}

func newRig(t *testing.T, server, dir string) *rig {
	fonts := newFonts(fontDirs()...)
	if fonts.load(fontFiles["s"][0]) == nil && fonts.load(fontFiles["s"][1]) == nil && fonts.load(fontFiles["s"][2]) == nil {
		t.Skip("no fonts to draw with")
	}
	api, err := newClient(server, "", dir)
	if err != nil {
		t.Fatal(err)
	}
	cache, _ := os.UserCacheDir()
	scr := &memScreen{w: 1860, h: 2480, ch: make(chan event)}
	r := &rig{t: t, scr: scr, shots: os.Getenv("SHOTS")}
	r.app = newApp(scr, &kit{fonts: fonts, core: newCore(filepath.Join(cache, "margin-kindle-test"))}, api, config{Size: 48})
	return r
}

// settle waits until nothing is being fetched.
func (r *rig) settle() {
	r.t.Helper()
	for end := time.After(60 * time.Second); r.busy != "" || r.running > 0 || len(r.todo) > 0; {
		select {
		case f := <-r.todo:
			f()
		case <-end:
			r.t.Fatalf("still %q", r.busy)
		}
	}
	if r.fault != "" {
		r.t.Fatalf("%T: %s", r.top(), r.fault)
	}
}

func (r *rig) shot(name string) {
	if r.shots != "" {
		r.n++
		if err := r.scr.save(filepath.Join(r.shots, fmt.Sprintf("%s-%02d-%s.png", r.t.Name(), r.n, name))); err != nil {
			r.t.Fatal(err)
		}
	}
}

func (r *rig) names() []string {
	var out []string
	for _, h := range r.hits {
		if h.name != "" && !strings.HasPrefix(h.name, "key ") {
			out = append(out, h.name)
		}
	}
	return out
}

// tapOn presses the middle of a control of the page shown, and says whether it was there.
func (r *rig) tapOn(name string) bool {
	r.t.Helper()
	for _, h := range r.hits {
		if h.name == name {
			x, y := (h.r.Min.X+h.r.Max.X)/2, (h.r.Min.Y+h.r.Max.Y)/2
			r.handle(event{"press", x, y})
			r.handle(event{"release", x, y})
			r.settle()
			return true
		}
	}
	return false
}

func (r *rig) must(name string) {
	r.t.Helper()
	if !r.tapOn(name) {
		r.t.Fatalf("no %q on the page: %q", name, r.names())
	}
}

// seek turns pages forwards until the control shows.
func (r *rig) seek(name string) bool {
	for {
		if slices.Contains(r.names(), name) {
			return true
		}
		if r.app.n >= len(r.pages)-1 {
			return false
		}
		r.turn(1)
		r.shot("page")
	}
}

func (r *rig) typed(s string) {
	r.t.Helper()
	for _, c := range s {
		k := string(c)
		if c == ' ' {
			k = "SPACE"
		}
		r.must("key " + k)
	}
}

func mock(t *testing.T) string {
	file, _ := filepath.Abs("../build/mock.cjs")
	if _, err := os.Stat(file); err != nil {
		t.Skip("no build/mock.cjs: pixi run core")
	}
	cmd := exec.Command("node", file)
	out, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Skip("no node")
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	line, err := bufio.NewReader(out).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return "http://127.0.0.1:" + strings.TrimSpace(line)
}

// answer gives any answer to the question shown, by whatever controls it has.
func (r *rig) answer() {
	r.t.Helper()
	switch {
	case slices.Contains(r.names(), "option A"):
		r.must("option A")
	case slices.Contains(r.names(), "True"):
		r.must("True")
	case slices.Contains(r.names(), "field"):
		r.must("field")
		r.shot("keyboard")
		if r.kb.layer == "number" {
			r.typed("0.5")
		} else {
			r.typed("because it is so")
		}
		r.must("key ENTER")
	case slices.Contains(r.names(), "figure"):
		for _, h := range r.hits { // a graph question: its marks are buttons too
			if h.name == "figure" {
				h.do(h.r.Dx()/2, h.r.Dy()/2)
				break
			}
		}
		for _, n := range r.names() {
			if n != "figure" && n != "back" && n != "A+" && n != "A−" && n != "Check" && n != "I have no idea" && !slices.Contains(sureNames, n) {
				r.must(n)
				break
			}
		}
		for _, d := range []string{"Right →", "↑ Up", "← Left", "↓ Down"} {
			if r.tapOn(d) {
				break
			}
		}
	}
	if !r.seek("Fairly sure") {
		r.t.Fatalf("no way to say how sure: %q", r.names())
	}
	r.must("Fairly sure")
	r.shot("answered")
	if !r.seek("Check") {
		r.t.Fatalf("cannot check: %q", r.names())
	}
	r.must("Check")
	r.shot("result")
}

func TestReading(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	r.start()
	r.settle()
	r.shot("home")
	r.must("Contents")
	r.shot("contents")
	r.must("back")
	r.must("Continue reading")
	r.shot("reader")
	sections, answers := 1, 0
	for step := 0; step < 80 && sections < 4; step++ {
		names := r.names()
		switch {
		case slices.Contains(names, "Skip these problems"):
			r.must("Skip these problems")
		case slices.Contains(names, "Next"):
			r.must("Next")
			sections++
			r.shot("section")
		case slices.Contains(names, "Next chapter"):
			r.must("Next chapter")
		case slices.Contains(names, "I have no idea") || slices.Contains(names, "option A") || slices.Contains(names, "field"):
			answers++
			if answers%3 == 0 && r.seek("I have no idea") {
				r.must("I have no idea")
			} else {
				r.answer()
			}
		case r.app.n < len(r.pages)-1:
			r.turn(1)
			r.shot("page")
		default:
			t.Fatalf("stuck in %q: %q", r.top().title(), names)
		}
	}
	if sections < 4 || answers == 0 {
		t.Fatalf("%d sections, %d answers", sections, answers)
	}
}

func TestPractice(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	r.start()
	r.settle()
	r.must("Start practice")
	seen := map[string]int{}
	for i := 0; i < 24; i++ {
		v := r.top().(*practice)
		if v.p.Next == nil {
			break
		}
		if v.p.Next.Item != nil {
			seen[v.p.Next.Item.Kind]++
		} else {
			seen["card "+v.p.Next.Card.Type]++
		}
		r.shot("question")
		for !slices.ContainsFunc(r.names(), func(n string) bool {
			return slices.Contains([]string{"option A", "True", "field", "figure", "Show answer"}, n)
		}) {
			if r.app.n >= len(r.pages)-1 {
				t.Fatalf("nothing to answer with: %q", r.names())
			}
			r.turn(1)
		}
		if r.tapOn("Show answer") {
			r.shot("result")
			if !r.seek("Got it") {
				t.Fatalf("no ratings: %q", r.names())
			}
			r.must("Got it")
			continue
		}
		r.answer()
		if !r.seek("Next question") {
			if v.res != nil && v.res.Pending {
				r.must("75%")
			}
			if !r.seek("Got it") && !r.seek("Next question") {
				t.Fatalf("no way on: %q", r.names())
			}
		}
		if !r.tapOn("Next question") {
			r.must("Got it")
		}
	}
	t.Log(seen)
	if len(seen) < 4 {
		t.Fatalf("too few kinds of question: %v", seen)
	}
}

// ---------- signing in ----------

func TestSignIn(t *testing.T) {
	// Access's two pages, as they are laid out, and an API behind them.
	var srv *httptest.Server
	mux := http.NewServeMux()
	mux.HandleFunc("/api/", func(w http.ResponseWriter, q *http.Request) {
		if k, err := q.Cookie("CF_Authorization"); err != nil || k.Value != "token" {
			http.Redirect(w, q, "/cdn-cgi/access/login?meta=x", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"books":[],"practice":{"due":3}}`)
	})
	mux.HandleFunc("/cdn-cgi/access/login", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `<form action="/other"><input name="q"></form><form id="totp-form" method="post" action="/cdn-cgi/access/verify-code?kid=1&amp;meta=x"><div><input type="hidden" name="nonce" value="n1"><input name="email"></div></form>`)
	})
	mux.HandleFunc("/cdn-cgi/access/verify-code", func(w http.ResponseWriter, q *http.Request) {
		if q.FormValue("email") != "a@b.co" || q.FormValue("nonce") != "n1" || q.FormValue("meta") != "x" {
			t.Errorf("sent %v", q.Form)
		}
		fmt.Fprint(w, `<form method="post" action="/cdn-cgi/access/callback"><input type="hidden" name="nonce" value="n2"><input name="code"></form>`)
	})
	mux.HandleFunc("/cdn-cgi/access/callback", func(w http.ResponseWriter, q *http.Request) {
		if q.FormValue("code") != "123456" {
			fmt.Fprint(w, `<form method="post" action="/cdn-cgi/access/callback"><input type="hidden" name="nonce" value="n3"><input name="code"></form>`)
			return
		}
		if q.FormValue("nonce") != "n3" {
			t.Errorf("the second try sent %v", q.Form)
		}
		http.SetCookie(w, &http.Cookie{Name: "CF_Authorization", Value: "token", Path: "/"})
		http.Redirect(w, q, "/api/health", http.StatusFound)
	})
	srv = httptest.NewServer(mux)
	defer srv.Close()
	dir := t.TempDir()
	r := newRig(t, srv.URL, dir)
	r.start()
	r.settle()
	if _, ok := r.top().(*signIn); !ok {
		t.Fatalf("shows %T", r.top())
	}
	r.must("field")
	r.shot("sign-in")
	r.typed("a@b.co")
	r.must("key ENTER")
	r.typed("111111")
	r.shot("code")
	r.hitKey("key ENTER")
	if r.fault != errWrongCode.Error() {
		t.Fatalf("a wrong code: %q", r.fault)
	}
	r.shot("wrong-code")
	r.tapOn("Close")
	r.must("field")
	for range 6 {
		r.must("key BACK")
	}
	r.typed("123456")
	r.must("key ENTER")
	if h, ok := r.top().(*home); !ok || h.data == nil || h.data.Practice.Due != 3 {
		t.Fatalf("after signing in: %T", r.top())
	}
	st, err := os.Stat(filepath.Join(dir, "login"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("the login file: %v %v", st, err)
	}
}

// hitKey is tapOn where a failure is expected.
func (r *rig) hitKey(name string) {
	for _, h := range r.hits {
		if h.name == name {
			h.do(0, 0)
			break
		}
	}
	for end := time.After(20 * time.Second); r.busy != ""; {
		select {
		case f := <-r.todo:
			f()
		case <-end:
			return
		}
	}
}

func TestLoginStaysWithAccess(t *testing.T) {
	page := &webPage{url: &url.URL{Scheme: "https", Host: "margin.example.com"}}
	c := &client{base: page.url}
	h := c.loginHTTP()
	for host, ok := range map[string]bool{"margin.example.com": true, "team.cloudflareaccess.com": true, "evil.com": false, "xcloudflareaccess.com": false} {
		req := &http.Request{URL: &url.URL{Scheme: "https", Host: host}, Header: http.Header{}}
		if err := h.CheckRedirect(req, nil); (err == nil) != ok {
			t.Errorf("%s: %v", host, err)
		}
	}
}

// ---------- the pieces ----------

func TestPaginate(t *testing.T) {
	rows := []row{{id: "a", h: 60}, {id: "g", h: 30, gap: true}, {id: "b", h: 30, keep: true}, {id: "c", h: 40}, {id: "h", h: 20, gap: true}, {id: "d", h: 500}, {id: "e", h: 10}}
	var got []string
	for _, p := range paginate(rows, 100) {
		var ids []string
		for _, r := range p.rows {
			ids = append(ids, r.id)
		}
		got = append(got, strings.Join(ids, ""))
	}
	if s := strings.Join(got, "|"); s != "ag|bch|d|e" {
		t.Fatal(s)
	}
}

func TestSimple(t *testing.T) {
	for s, want := range map[string]bool{"Plain words, no more.": true, "costs $5": false, "1. one": false, "- x": false, "a *b*": false, "x\ny": false} {
		if simple(s) != want {
			t.Errorf("%q", s)
		}
	}
	// What skips the parser must come out of it the same.
	c := newCore("")
	c.warm()
	md := "Plain words (and more), it's all: said; 50% of it."
	v, err := c.md(nil, c.vm.ToValue(md), c.vm.ToValue(false), c.vm.ToValue([]string{}))
	var out []block
	if err != nil || json.Unmarshal([]byte(v.String()), &out) != nil || len(out) != 1 || out[0].Runs[0].S != md {
		t.Fatalf("%v %v", err, v)
	}
}

func TestSnapAndTicks(t *testing.T) {
	if got := fmt.Sprint(ticks(0, 100, 5), ticks(0, 1, 5)); got != "[0 20 40 60 80 100] [0 0.2 0.4 0.6000000000000001 0.8 1]" {
		t.Error(got)
	}
	if v := snap(33.4, figAxis{Min: 0, Max: 100}); v != 34 && v != 33 && v != 32 {
		t.Error(v)
	}
}

func TestChanged(t *testing.T) {
	a, b := image.NewGray(image.Rect(0, 0, 100, 400)), image.NewGray(image.Rect(0, 0, 100, 400))
	b.Pix[10*100+5], b.Pix[12*100+50], b.Pix[300*100+7] = 9, 9, 9
	if got := fmt.Sprint(changed(a, b)); got != "[(5,10)-(51,13) (7,300)-(8,301)]" {
		t.Error(got)
	}
}

// sample holds one of each graph question, and what else the mock's walk does not meet.
type sample struct {
	a    *app
	mode string
	ans  *graphAnswer
	rev  *graphReveal
}

func (v *sample) title() string { return v.mode }
func (v *sample) build(f *flow) {
	if v.mode == "text" {
		f.md("| Outcome | Count | Share |\n|---|---|---|\n| A long cell that has to be broken over several lines because it is wide, wider than its share | 2 | $\\frac{1}{3}$ |\n| B | 4 | $\\frac{2}{3}$ |\n\n> A quotation, see Figure 1.\n\n```\nx = 1\n```\n\n$$\\sum_{i=1}^{n} x_i = \\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} \\sqrt{\\underbrace{x+y}_{z}} \\quad \\boxed{E}$$\n\n漢字とかなの文章です。 $\\bad{$", mdOpts{figs: []string{"1"}, onFig: func(string) {}})
		return
	}
	fig := &figure{}
	json.Unmarshal([]byte(`{"x":{"label":"Quantity","min":0,"max":100},"y":{"label":"Price ($)","min":0,"max":10},
	 "curves":[{"id":"S","label":"Supply","points":[[0,1],[100,9]]},{"id":"D","label":"Demand","points":[[0,9],[100,1]],"style":"dashed"}],
	 "points":[{"id":"p1","label":"E","x":50,"y":5},{"id":"p2","label":"F","x":80,"y":2.6}],
	 "regions":[{"id":"r1","label":"A","polygon":[[0,9],[50,5],[0,5]]},{"id":"r2","label":"B","polygon":[[0,1],[50,5],[0,5]]}]}`), fig)
	var pick func(graphAnswer)
	if v.rev == nil {
		pick = func(g graphAnswer) { v.ans = &g; v.a.render() }
	}
	f.figure(fig, &graphSpec{Mode: v.mode, Directions: []string{"left", "right"}}, v.ans, v.rev, pick)
}

func TestFigures(t *testing.T) {
	r := newRig(t, "http://127.0.0.1:1", t.TempDir())
	ten, five := 10.0, 5.0
	want := map[string]graphReveal{"regions": {Correct: graphAnswer{Marks: []string{"r1"}}}, "point": {Correct: graphAnswer{Marks: []string{"p2"}}}, "curve": {Correct: graphAnswer{Marks: []string{"S"}}},
		"shift": {Correct: graphAnswer{Curve: "S", Direction: "right"}}, "place": {Correct: graphAnswer{X: &ten, Y: &five}}}
	for _, mode := range []string{"regions", "point", "curve", "shift", "place"} {
		v := &sample{a: r.app, mode: mode}
		r.stack = []view{v}
		r.render()
		for _, h := range r.hits {
			if h.name == "figure" {
				h.do(h.r.Dx()*30/100, h.r.Dy()*45/100)
			}
		}
		if mode == "shift" {
			r.must("← Left")
		}
		if mode == "curve" || mode == "shift" {
			r.must("Demand")
		}
		if mode == "point" {
			r.must("E")
		}
		if !v.ans.marked(mode) {
			t.Errorf("%s: a tap marked nothing", mode)
		}
		r.shot(mode)
		x := want[mode]
		v.rev = &x
		r.render()
		r.shot(mode + "-after")
	}
	r.stack = []view{&sample{a: r.app, mode: "text"}}
	r.render()
	r.shot("text")
	if !slices.Contains(r.names(), "1") {
		t.Error("the figure named in the text cannot be opened")
	}
}
