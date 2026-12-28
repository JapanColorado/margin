package main

import (
	"bufio"
	"io"
	"os"
	"path/filepath"
	"testing"
)

// The plugin's side of the pipes, in Go: what it is told of the page is what is in the file.
func TestShared(t *testing.T) {
	file := filepath.Join(t.TempDir(), "page")
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	said := bufio.NewScanner(outR)
	got := make(chan string, 20)
	go func() {
		for said.Scan() {
			got <- said.Text()
		}
		close(got)
	}()
	s, err := openShared("800x1000", file, inR, outW)
	if err != nil {
		t.Fatal(err)
	}
	expect := func(want string) {
		t.Helper()
		if l := <-got; l != want {
			t.Fatalf("said %q, want %q", l, want)
		}
	}
	expect("ready")
	c := newCanvas(s.size())
	c.fill(10, 20, 30, 40, black)
	s.show(c)
	expect("clear")
	c.fill(100, 500, 7, 9, black)
	s.show(c)
	expect("show 100 500 7 9")
	if b, _ := os.ReadFile(file); len(b) != 800*1000 || string(b) != string(c.Pix) {
		t.Error("the file does not hold the page")
	}
	s.show(c) // nothing changed: nothing said
	s.redraw()
	s.show(c)
	expect("clear")
	go io.WriteString(inW, "press 5 6\nnonsense\nmove x 1\nmove 7 8\ncancel\nrelease 9 10\n")
	for _, want := range []event{{"press", 5, 6}, {"move", 7, 8}, {"cancel", 0, 0}, {"release", 9, 10}} {
		if e := <-s.events(); e != want {
			t.Errorf("heard %v, want %v", e, want)
		}
	}
	inW.Close()
	if e := <-s.events(); e.kind != "close" {
		t.Errorf("KOReader went, and the app heard %v", e)
	}
	s.close()
	expect("bye")
	for _, bad := range []string{"", "800", "10x10", "ax900"} {
		if _, err := openShared(bad, file+"2", inR, outW); err == nil {
			t.Errorf("a page of %q was made", bad)
		}
	}
	if _, err := openShared("800x1000", file, inR, outW); err == nil {
		t.Error("another's file was taken over")
	}
}

func TestCancel(t *testing.T) {
	a := &app{todo: make(chan func(), 4)}
	a.handle(event{"press", 900, 900})
	a.handle(event{kind: "cancel"})
	a.handle(event{"release", 900, 900}) // would tap, on an app with no pages
	if a.down != nil {
		t.Error("the touch is still down")
	}
}
