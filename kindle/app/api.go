package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "golang.org/x/crypto/x509roots/fallback" // the Kindle's own certificate store is not where Go looks
	_ "golang.org/x/image/webp"
	"golang.org/x/net/html"
)

// The server's API (docs/api.md), and signing in to Cloudflare Access in front of it.

type config struct {
	Server string `json:"server"`
	Token  string `json:"token"` // a test server's access token (server.token)
	Size   int    `json:"text_size"`
}

type apiError struct {
	Status int
	Detail string
}

func (e *apiError) Error() string { return e.Detail }

var errSignedOut = errors.New("Signed out.")

type client struct {
	base    *url.URL
	token   string
	dir     string // where the login is kept
	cookie  string // CF_Authorization
	http    *http.Client
	slow    *http.Client // for a chat's reply, which may take minutes
	pending *loginForm
}

func newClient(server, token, dir string) (*client, error) {
	u, err := url.Parse(strings.TrimRight(server, "/"))
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("not a server address: %q", server)
	}
	c := &client{base: u, token: token, dir: dir}
	c.http = &http.Client{Timeout: 90 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	c.slow = &http.Client{CheckRedirect: c.http.CheckRedirect}
	if b, err := os.ReadFile(c.loginFile()); err == nil {
		c.cookie = strings.TrimSpace(string(b))
	}
	return c, nil
}

func (c *client) loginFile() string { return filepath.Join(c.dir, "login") }

const agent = "Margin-Kindle/1.0 (Linux; armv7l)"

func (c *client) send(method, path string, body any) (*http.Response, error) {
	return c.sendBy(context.Background(), c.http, method, path, body)
}

func (c *client) sendBy(ctx context.Context, by *http.Client, method, path string, body any) (*http.Response, error) {
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base.String()+path, r)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", agent)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	if c.cookie != "" {
		req.Header.Set("Cookie", "CF_Authorization="+c.cookie)
	}
	res, err := by.Do(req)
	if err != nil {
		return nil, &apiError{0, "Cannot reach the Margin server. Check the Wi-Fi connection."}
	}
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		res.Body.Close()
		return nil, errSignedOut // only Access redirects an API call
	}
	if res.StatusCode >= 400 {
		defer res.Body.Close()
		isJSON := strings.Contains(res.Header.Get("Content-Type"), "json")
		if !isJSON && (res.StatusCode == 401 || res.StatusCode == 403) {
			return nil, errSignedOut
		}
		b, _ := io.ReadAll(io.LimitReader(res.Body, 1<<16))
		var d struct{ Detail any }
		detail := "The server answered " + res.Status + "."
		if json.Unmarshal(b, &d) == nil {
			switch v := d.Detail.(type) {
			case string:
				detail = v
			case []any:
				var ms []string
				for _, x := range v {
					if m, ok := x.(map[string]any); ok {
						ms = append(ms, fmt.Sprint(m["msg"]))
					}
				}
				detail = strings.Join(ms, "; ")
			}
		}
		return nil, &apiError{res.StatusCode, detail}
	}
	return res, nil
}

// quiet is the longest wait for a stream's next line; the server sends one every 15 seconds.
const quiet = 60 * time.Second

// events reads what the server sends while a chat's reply is written, up to its "end". It says whether that came.
func (c *client) events(ctx context.Context, method, path string, body any, on func(chatEvent)) (bool, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	watch := time.AfterFunc(quiet, cancel)
	defer watch.Stop()
	res, err := c.sendBy(ctx, c.slow, method, path, body)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	r := bufio.NewReader(res.Body)
	for {
		line, err := r.ReadBytes('\n')
		if err != nil {
			return false, nil
		}
		watch.Reset(quiet)
		if data, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			var e chatEvent
			if json.Unmarshal(data, &e) != nil {
				continue
			}
			if e.Type == "end" {
				return true, nil
			}
			on(e)
		}
	}
}

func call[T any](c *client, method, path string, body any) (*T, error) {
	res, err := c.send(method, path, body)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	out := new(T)
	if err := json.NewDecoder(res.Body).Decode(out); err != nil {
		return nil, fmt.Errorf("The server's answer could not be read (%v).", err)
	}
	return out, nil
}

// picture fetches an image and flattens it to grey.
func (c *client) picture(path string) (*image.Gray, error) {
	if !strings.HasPrefix(path, "/") {
		return nil, errors.New("not the server's picture") // never fetched from elsewhere
	}
	res, err := c.send("GET", path, nil)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	conf, _, err := image.DecodeConfig(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	if conf.Width*conf.Height > 40_000_000 {
		return nil, errors.New("picture too large")
	}
	img, _, err := image.Decode(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	r := img.Bounds()
	out := image.NewGray(image.Rect(0, 0, r.Dx(), r.Dy()))
	if g, ok := img.(*image.Gray); ok {
		for y := 0; y < r.Dy(); y++ {
			copy(out.Pix[y*out.Stride:(y+1)*out.Stride], g.Pix[g.PixOffset(r.Min.X, r.Min.Y+y):])
		}
		return out, nil
	}
	seen := map[color.Color]uint8{}
	pal, isPal := img.(*image.Paletted)
	for y := 0; y < r.Dy(); y++ {
		for x := 0; x < r.Dx(); x++ {
			px := img.At(r.Min.X+x, r.Min.Y+y)
			if isPal {
				v, ok := seen[pal.Palette[pal.ColorIndexAt(r.Min.X+x, r.Min.Y+y)]]
				if !ok {
					v = grayPixel(px)
					seen[px] = v
				}
				out.Pix[y*out.Stride+x] = v
				continue
			}
			out.Pix[y*out.Stride+x] = grayPixel(px)
		}
	}
	return out, nil
}

// ---------- signing in ----------

// Access's login is a web page: a form for the email address, then one for the code it sends there. The two forms are
// read and posted here, so that no browser is needed; the login that comes back (CF_Authorization, a month) is kept
// readable by root only.
type loginForm struct {
	action *url.URL
	fields url.Values
	http   *http.Client
}

func (c *client) loginHTTP() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Jar: jar, Timeout: 40 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 12 {
			return errors.New("too many redirects")
		}
		// The email address and code go to Access and the server, nowhere else.
		if h := req.URL.Hostname(); h != c.base.Hostname() && !strings.HasSuffix(h, ".cloudflareaccess.com") {
			return fmt.Errorf("the login led to %s", h)
		}
		req.Header.Set("User-Agent", agent)
		return nil
	}}
}

// sendCode asks Access to email a code.
func (c *client) sendCode(email string) error {
	h := c.loginHTTP()
	page, err := loginPage(h, "GET", c.base.String()+"/api/health", nil)
	if err != nil {
		return err
	}
	f := page.form("email")
	if f == nil {
		return errors.New("The sign-in page has changed: it asks for no email address.")
	}
	f.fields.Set("email", email)
	page, err = loginPage(h, "POST", f.action.String(), f.fields)
	if err != nil {
		return err
	}
	if f = page.form("code"); f == nil {
		return errors.New("The sign-in page has changed: it asks for no code.")
	}
	f.http = h
	c.pending = f
	return nil
}

var errWrongCode = errors.New("That code was not accepted.")

// enterCode finishes the login with the code from the email.
func (c *client) enterCode(code string) error {
	f := c.pending
	if f == nil {
		return errors.New("Ask for a code first.")
	}
	f.fields.Set("code", strings.TrimSpace(code))
	page, err := loginPage(f.http, "POST", f.action.String(), f.fields)
	if err != nil {
		return err
	}
	for _, k := range f.http.Jar.Cookies(c.base) {
		if k.Name == "CF_Authorization" && page.url.Hostname() == c.base.Hostname() {
			c.cookie = k.Value
			c.pending = nil
			os.MkdirAll(c.dir, 0o700)
			return os.WriteFile(c.loginFile(), []byte(k.Value), 0o600)
		}
	}
	if again := page.form("code"); again != nil {
		again.http = f.http
		c.pending = again
	}
	return errWrongCode
}

func (c *client) signOut() {
	c.cookie = ""
	os.Remove(c.loginFile())
}

type webPage struct {
	url  *url.URL
	root *html.Node
}

func loginPage(h *http.Client, method, addr string, form url.Values) (*webPage, error) {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequest(method, addr, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", agent)
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	res, err := h.Do(req)
	if err != nil {
		return nil, errors.New("The sign-in page could not be reached. Check the Wi-Fi connection.")
	}
	defer res.Body.Close()
	root, err := html.Parse(io.LimitReader(res.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	return &webPage{res.Request.URL, root}, nil
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}

// form finds the page's form that has a field of this name, with its hidden fields filled in.
func (p *webPage) form(field string) *loginForm {
	var found *loginForm
	var walk func(n *html.Node, f *loginForm, has *bool)
	walk = func(n *html.Node, f *loginForm, has *bool) {
		if n.Type == html.ElementNode && n.Data == "form" && found == nil {
			u, err := p.url.Parse(attr(n, "action"))
			if err == nil && (strings.HasSuffix(u.Hostname(), ".cloudflareaccess.com") || u.Hostname() == p.url.Hostname()) {
				g, ok := &loginForm{action: u, fields: url.Values{}}, false
				for k := n.FirstChild; k != nil; k = k.NextSibling {
					walk(k, g, &ok)
				}
				if ok {
					found = g
				}
			}
			return
		}
		if n.Type == html.ElementNode && n.Data == "input" && f != nil && attr(n, "name") != "" {
			f.fields.Set(attr(n, "name"), attr(n, "value"))
			*has = *has || attr(n, "name") == field
		}
		for k := n.FirstChild; k != nil; k = k.NextSibling {
			walk(k, f, has)
		}
	}
	walk(p.root, nil, nil)
	return found
}
