package main

import (
	"compress/gzip"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/dop251/goja"
)

// The script library (kindle/core/core.ts): Markdown to blocks and TeX to outlines, by the web app's own code. It
// takes a couple of seconds to start and up to a quarter of a second for a formula, so everything it makes is kept
// on disk; a page read once is laid out without it.

//go:embed core.js
var coreSource string

type run struct {
	S    string `json:"s"`
	Tex  string `json:"tex"`
	Img  string `json:"img"`
	Br   int    `json:"br"`
	B    int    `json:"b"`
	I    int    `json:"i"`
	U    int    `json:"u"`
	Code int    `json:"code"`
	Sup  int    `json:"sup"`
	Fig  string `json:"fig"`
}

type block struct {
	K      string    `json:"k"`
	Runs   []run     `json:"runs"`
	Tex    string    `json:"tex"`
	Level  int       `json:"level"`
	Depth  int       `json:"depth"`
	Quote  int       `json:"quote"`
	Mark   string    `json:"mark"`
	Centre int       `json:"centre"`
	Rows   [][][]run `json:"rows"`
}

type formula struct {
	Err string  `json:"err"`
	X   float64 `json:"x"`
	W   float64 `json:"w"`
	H   float64 `json:"h"`
	D   float64 `json:"d"`
	Ops []struct {
		M [6]float64 `json:"m"`
		P string     `json:"p"`
		R []float64  `json:"r"`
		T string     `json:"t"`
		C []float64  `json:"c"`
	} `json:"ops"`
}

type core struct {
	dir      string // the cache; "" keeps nothing
	version  string
	mu       sync.Mutex // the interpreter: one call at a time
	vm       *goja.Runtime
	md, tex  goja.Callable
	calc     goja.Callable
	mem      sync.Map
	startErr error
}

func newCore(dir string) *core {
	sum := sha256.Sum256([]byte(coreSource))
	c := &core{dir: dir, version: hex.EncodeToString(sum[:4])}
	if dir != "" {
		// What another version of the library made is of no more use.
		old, _ := os.ReadDir(dir)
		for _, e := range old {
			if e.IsDir() && e.Name() != c.version && len(e.Name()) == 8 {
				os.RemoveAll(filepath.Join(dir, e.Name()))
			}
		}
	}
	return c
}

func (c *core) start() error {
	if c.vm != nil || c.startErr != nil {
		return c.startErr
	}
	vm := goja.New()
	vm.Set("window", vm.GlobalObject())
	vm.Set("self", vm.GlobalObject())
	if _, err := vm.RunScript("core.js", coreSource); err != nil {
		c.startErr = err
		return err
	}
	c.md, _ = goja.AssertFunction(vm.Get("marginMarkdown"))
	c.tex, _ = goja.AssertFunction(vm.Get("marginTex"))
	c.calc, _ = goja.AssertFunction(vm.Get("marginCalc"))
	if c.md == nil || c.tex == nil || c.calc == nil {
		c.startErr = errors.New("core.js defines nothing")
		return c.startErr
	}
	c.vm = vm
	return nil
}

// warm starts the interpreter ahead of its first use.
func (c *core) warm() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.start()
}

func (c *core) cached(kind, key string, out any, make func() (string, error)) error {
	sum := sha256.Sum256([]byte(kind + "\x00" + key))
	id := hex.EncodeToString(sum[:16])
	var file string
	if c.dir != "" {
		file = filepath.Join(c.dir, c.version, id[:2], id[2:])
		if f, err := os.Open(file); err == nil {
			z, err := gzip.NewReader(f)
			if err == nil {
				err = json.NewDecoder(z).Decode(out)
			}
			f.Close()
			if err == nil {
				return nil
			}
		}
	}
	c.mu.Lock()
	s, err := "", c.start()
	if err == nil {
		s, err = make()
	}
	c.mu.Unlock()
	if err != nil {
		return err
	}
	if file != "" {
		os.MkdirAll(filepath.Dir(file), 0o755)
		if f, err := os.CreateTemp(filepath.Dir(file), "new"); err == nil {
			z := gzip.NewWriter(f)
			io.WriteString(z, s)
			z.Close()
			f.Close()
			os.Rename(f.Name(), file)
		}
	}
	return json.Unmarshal([]byte(s), out)
}

// simple text has nothing in it that Markdown, HTML or mathematics could read: it needs no parsing.
func simple(s string) bool {
	if strings.ContainsAny(s, "*_`$\\<>&[]|~#\n\r\t@") || strings.Contains(s, "http") || strings.Contains(s, "www.") {
		return false
	}
	t := strings.TrimSpace(s)
	if t == "" || strings.Contains(t, "  ") {
		return false
	}
	// "1. ", "- ", "+ ", "---", "===" open lists and rules.
	return t[0] != '-' && t[0] != '+' && t[0] != '=' && !(t[0] >= '0' && t[0] <= '9')
}

func (c *core) markdown(md string, html bool, figs []string) []block {
	if strings.TrimSpace(md) == "" {
		return nil
	}
	if simple(md) && len(figs) == 0 {
		return []block{{K: "p", Runs: []run{{S: strings.TrimSpace(md)}}}}
	}
	kind := "md"
	if html {
		kind = "html"
	}
	key := strings.Join(figs, ",") + "\x00" + md
	if v, ok := c.mem.Load(kind + key); ok {
		return v.([]block)
	}
	var out []block
	err := c.cached(kind, key, &out, func() (string, error) {
		v, err := c.md(goja.Undefined(), c.vm.ToValue(md), c.vm.ToValue(html), c.vm.ToValue(figs))
		if err != nil {
			return "", err
		}
		return v.String(), nil
	})
	if err != nil {
		return []block{{K: "p", Runs: []run{{S: md}}}} // as written, rather than nothing
	}
	c.mem.Store(kind+key, out)
	return out
}

func (c *core) formula(tex string, display bool) *formula {
	kind := "tex"
	if display {
		kind = "display"
	}
	if v, ok := c.mem.Load(kind + tex); ok {
		return v.(*formula)
	}
	f := &formula{}
	err := c.cached(kind, tex, f, func() (string, error) {
		v, err := c.tex(goja.Undefined(), c.vm.ToValue(tex), c.vm.ToValue(display))
		if err != nil {
			return "", err
		}
		return v.String(), nil
	})
	if err != nil {
		f.Err = err.Error()
	}
	c.mem.Store(kind+tex, f)
	return f
}

type calculated struct {
	Err  string `json:"err"`
	Out  string `json:"out"`  // TeX
	Frac string `json:"frac"` // TeX: the same as a fraction, where it is one
	Text string `json:"text"` // a number, as an answer takes it
}

const calcTime = 20 * time.Second

// calculate works out a line on a book's calculator (0: that of questions of no book).
func (c *core) calculate(book int, level, line string, degrees bool) *calculated {
	c.mu.Lock()
	defer c.mu.Unlock()
	r := &calculated{}
	if err := c.start(); err != nil {
		r.Err = err.Error()
		return r
	}
	stop := time.AfterFunc(calcTime, func() { c.vm.Interrupt("slow") })
	v, err := c.calc(goja.Undefined(), c.vm.ToValue(book), c.vm.ToValue(level), c.vm.ToValue(line), c.vm.ToValue(degrees))
	stop.Stop()
	c.vm.ClearInterrupt()
	var slow *goja.InterruptedError
	switch {
	case errors.As(err, &slow):
		r.Err = "That takes too long to work out"
	case err != nil:
		r.Err = "Couldn't work that out"
	default:
		json.Unmarshal([]byte(v.String()), r)
	}
	return r
}

// resetCalculator forgets a book's variables and functions.
func (c *core) resetCalculator(book int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.start() == nil {
		if f, ok := goja.AssertFunction(c.vm.Get("marginCalcReset")); ok {
			f(goja.Undefined(), c.vm.ToValue(book))
		}
	}
}
