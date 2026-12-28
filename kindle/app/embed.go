package main

import (
	"bufio"
	"fmt"
	"image"
	"io"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// Margin inside KOReader (koreader/margin.koplugin): the plugin starts this program with -embed and shows its pages as
// one of KOReader's own. The page is a file both have in memory, a byte of grey a pixel. Over the two pipes go lines:
// from here "ready", "show x y w h" (this box changed), "clear" (everything, and wipe the e-ink) and "bye"; from the
// plugin "press x y", "move x y", "release x y", "cancel" and "close". When either side is gone its pipe ends, and the
// other puts itself away.

type sharedScreen struct {
	page  *image.Gray
	fresh bool // the next show is of everything
	out   io.Writer
	ch    chan event
}

// openShared makes the page's file, which must not be there yet; size is "<width>x<height>".
func openShared(size, file string, in io.Reader, out io.Writer) (*sharedScreen, error) {
	ws, hs, _ := strings.Cut(size, "x")
	w, err1 := strconv.Atoi(ws)
	h, err2 := strconv.Atoi(hs)
	if err1 != nil || err2 != nil || w < 600 || h < 600 || w > 8000 || h > 8000 {
		return nil, fmt.Errorf("-embed %q: not a screen's width and height", size)
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := f.Truncate(int64(w * h)); err != nil {
		return nil, err
	}
	pix, err := syscall.Mmap(int(f.Fd()), 0, w*h, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", file, err)
	}
	s := &sharedScreen{page: &image.Gray{Pix: pix, Stride: w, Rect: image.Rect(0, 0, w, h)}, fresh: true, out: out, ch: make(chan event, 256)}
	if _, err := fmt.Fprintln(out, "ready"); err != nil {
		return nil, err
	}
	go s.listen(in)
	return s, nil
}

func (s *sharedScreen) listen(in io.Reader) {
	lines := bufio.NewScanner(in)
	for lines.Scan() {
		e, ok := parseEvent(lines.Text())
		if !ok {
			continue
		}
		if e.kind != "move" {
			s.ch <- e
			continue
		}
		select {
		case s.ch <- e:
		default: // the app is behind: the next one will do
		}
	}
	s.ch <- event{kind: "close"} // KOReader is gone
}

func parseEvent(line string) (event, bool) {
	f := strings.Fields(line)
	if len(f) == 1 && (f[0] == "close" || f[0] == "cancel") {
		return event{kind: f[0]}, true
	}
	if len(f) != 3 || f[0] != "press" && f[0] != "move" && f[0] != "release" {
		return event{}, false
	}
	x, err1 := strconv.Atoi(f[1])
	y, err2 := strconv.Atoi(f[2])
	return event{f[0], x, y}, err1 == nil && err2 == nil
}

func (s *sharedScreen) size() (int, int)     { return s.page.Rect.Dx(), s.page.Rect.Dy() }
func (s *sharedScreen) events() <-chan event { return s.ch }
func (s *sharedScreen) redraw()              { s.fresh = true }

func (s *sharedScreen) show(c *canvas) {
	msg := "clear\n"
	if !s.fresh {
		msg = ""
		for _, r := range changed(s.page, c.Gray) {
			msg += fmt.Sprintf("show %d %d %d %d\n", r.Min.X, r.Min.Y, r.Dx(), r.Dy())
		}
	}
	s.fresh = false
	copy(s.page.Pix, c.Pix)
	io.WriteString(s.out, msg)
}

func (s *sharedScreen) close() {
	io.WriteString(s.out, "bye\n")
	syscall.Munmap(s.page.Pix)
	s.page = nil
}
