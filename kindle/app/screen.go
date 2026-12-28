package main

import (
	"fmt"
	"image"
	"image/png"
	"os"

	"github.com/jezek/xgb"
	"github.com/jezek/xgb/xproto"
)

// Where the canvas is shown. On the Kindle an X window: the window manager reads what kind of window it is from its
// title (application layer, no system bars), and X sends the e-ink controller whatever part of it changes. Inside
// KOReader, a page KOReader shows (embed.go). The tests use one that only keeps the picture.

type event struct {
	kind string // press, move, release, cancel (the touch came to nothing), expose, close
	x, y int
}

type screen interface {
	size() (int, int)
	show(c *canvas) // sends what differs from what was last shown
	redraw()        // the next show sends everything
	events() <-chan event
	close()
}

const windowTitle = "L:A_N:application_ID:com.russelldwhite.margin_PC:N_O:U"

type xScreen struct {
	conn   *xgb.Conn
	win    xproto.Window
	gc     xproto.Gcontext
	depth  byte
	bpp    int
	pad    int
	w, h   int
	last   *image.Gray
	ch     chan event
	levels [256]uint32
	maxReq int
}

func openX() (*xScreen, error) {
	conn, err := xgb.NewConn()
	if err != nil {
		return nil, err
	}
	setup := xproto.Setup(conn)
	s := setup.DefaultScreen(conn)
	x := &xScreen{conn: conn, w: int(s.WidthInPixels), h: int(s.HeightInPixels), depth: s.RootDepth, ch: make(chan event, 256)}
	for _, f := range setup.PixmapFormats {
		if f.Depth == s.RootDepth {
			x.bpp, x.pad = int(f.BitsPerPixel), int(f.ScanlinePad)
		}
	}
	for _, d := range s.AllowedDepths {
		for _, v := range d.Visuals {
			if v.VisualId == s.RootVisual {
				for i := range x.levels {
					x.levels[i] = grayLevel(uint32(i), v.Class, v.RedMask, v.GreenMask, v.BlueMask)
				}
			}
		}
	}
	if x.bpp != 8 && x.bpp != 16 && x.bpp != 32 {
		return nil, fmt.Errorf("a screen of %d bits per pixel is not supported", x.bpp)
	}
	x.maxReq = int(setup.MaximumRequestLength)*4 - 64
	x.win, _ = xproto.NewWindowId(conn)
	err = xproto.CreateWindowChecked(conn, s.RootDepth, x.win, s.Root, 0, 0, uint16(x.w), uint16(x.h), 0, xproto.WindowClassInputOutput, s.RootVisual,
		xproto.CwBackPixel|xproto.CwEventMask, []uint32{x.levels[255], xproto.EventMaskExposure | xproto.EventMaskButtonPress | xproto.EventMaskButtonRelease | xproto.EventMaskButtonMotion | xproto.EventMaskStructureNotify}).Check()
	if err != nil {
		return nil, err
	}
	xproto.ChangeProperty(conn, xproto.PropModeReplace, x.win, xproto.AtomWmName, xproto.AtomString, 8, uint32(len(windowTitle)), []byte(windowTitle))
	class := "margin\x00Margin\x00"
	xproto.ChangeProperty(conn, xproto.PropModeReplace, x.win, xproto.AtomWmClass, xproto.AtomString, 8, uint32(len(class)), []byte(class))
	x.gc, _ = xproto.NewGcontextId(conn)
	xproto.CreateGC(conn, x.gc, xproto.Drawable(x.win), 0, nil)
	if err := xproto.MapWindowChecked(conn, x.win).Check(); err != nil {
		return nil, err
	}
	go x.loop()
	return x, nil
}

func grayLevel(v uint32, class byte, r, g, b uint32) uint32 {
	if r == 0 && g == 0 && b == 0 { // a grey screen: the level itself
		return v
	}
	put := func(mask uint32) uint32 {
		if mask == 0 {
			return 0
		}
		shift, top := 0, mask
		for top&1 == 0 {
			top >>= 1
			shift++
		}
		return (v * top / 255) << shift
	}
	return put(r) | put(g) | put(b)
}

func (x *xScreen) loop() {
	for {
		ev, err := x.conn.WaitForEvent()
		if ev == nil && err == nil {
			x.ch <- event{kind: "close"}
			return
		}
		switch e := ev.(type) {
		case xproto.ExposeEvent:
			if e.Count == 0 {
				x.ch <- event{kind: "expose"}
			}
		case xproto.ButtonPressEvent:
			if e.Detail == 1 {
				x.ch <- event{"press", int(e.EventX), int(e.EventY)}
			}
		case xproto.MotionNotifyEvent:
			select {
			case x.ch <- event{"move", int(e.EventX), int(e.EventY)}:
			default: // the app is behind: the next one will do
			}
		case xproto.ButtonReleaseEvent:
			if e.Detail == 1 {
				x.ch <- event{"release", int(e.EventX), int(e.EventY)}
			}
		case xproto.DestroyNotifyEvent:
			x.ch <- event{kind: "close"}
			return
		}
	}
}

func (x *xScreen) size() (int, int)     { return x.w, x.h }
func (x *xScreen) events() <-chan event { return x.ch }
func (x *xScreen) redraw()              { x.last = nil }
func (x *xScreen) close()               { x.conn.Close() }

func (x *xScreen) show(c *canvas) {
	for _, r := range changed(x.last, c.Gray) {
		x.put(c.Gray, r)
	}
	x.conn.Sync()
	if x.last == nil {
		x.last = image.NewGray(c.Rect)
	}
	copy(x.last.Pix, c.Pix)
}

func (x *xScreen) put(img *image.Gray, r image.Rectangle) {
	w := r.Dx()
	stride := (w*x.bpp + x.pad - 1) / x.pad * x.pad / 8
	rows := max(1, x.maxReq/stride)
	for y := r.Min.Y; y < r.Max.Y; y += rows {
		n := min(rows, r.Max.Y-y)
		buf := make([]byte, stride*n)
		for j := 0; j < n; j++ {
			src := img.Pix[img.PixOffset(r.Min.X, y+j):img.PixOffset(r.Max.X, y+j)]
			dst := buf[j*stride:]
			switch x.bpp {
			case 8:
				for i, v := range src {
					dst[i] = byte(x.levels[v])
				}
			case 16:
				for i, v := range src {
					l := x.levels[v]
					dst[2*i], dst[2*i+1] = byte(l), byte(l>>8)
				}
			case 32:
				for i, v := range src {
					l := x.levels[v]
					dst[4*i], dst[4*i+1], dst[4*i+2], dst[4*i+3] = byte(l), byte(l>>8), byte(l>>16), 0xff
				}
			}
		}
		xproto.PutImage(x.conn, xproto.ImageFormatZPixmap, xproto.Drawable(x.win), x.gc, uint16(w), uint16(n), int16(r.Min.X), int16(y), 0, x.depth, buf)
	}
}

// changed finds what differs, as a few boxes: bands of rows that changed, each as wide as its changes. Bands close
// together are one, since the e-ink refreshes each box by itself.
func changed(old, now *image.Gray) []image.Rectangle {
	if old == nil {
		return []image.Rectangle{now.Rect}
	}
	var out []image.Rectangle
	w, h := now.Rect.Dx(), now.Rect.Dy()
	for y := 0; y < h; y++ {
		a, b := old.Pix[y*old.Stride:y*old.Stride+w], now.Pix[y*now.Stride:y*now.Stride+w]
		if string(a) == string(b) {
			continue
		}
		x0, x1 := 0, w
		for a[x0] == b[x0] {
			x0++
		}
		for a[x1-1] == b[x1-1] {
			x1--
		}
		r := image.Rect(x0, y, x1, y+1)
		if n := len(out); n > 0 && y-out[n-1].Max.Y < 60 {
			out[n-1] = out[n-1].Union(r)
		} else {
			out = append(out, r)
		}
	}
	return out
}

// memScreen keeps the picture: the tests' screen.
type memScreen struct {
	w, h int
	img  *image.Gray
	ch   chan event
}

func (m *memScreen) size() (int, int) { return m.w, m.h }
func (m *memScreen) show(c *canvas) {
	m.img = image.NewGray(c.Rect)
	copy(m.img.Pix, c.Pix)
}
func (m *memScreen) redraw()              {}
func (m *memScreen) events() <-chan event { return m.ch }
func (m *memScreen) close()               {}
func (m *memScreen) save(file string) error {
	f, err := os.Create(file)
	if err != nil {
		return err
	}
	defer f.Close()
	return png.Encode(f, m.img)
}
