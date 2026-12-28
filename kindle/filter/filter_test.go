package main

import (
	"errors"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

func TestDecide(t *testing.T) {
	safe := map[string]string{
		"www.google.com.": googleSafe, "google.de": googleSafe, "WWW.Google.co.uk.": googleSafe, "images.google.com.au": googleSafe,
		"www.bing.com": "strict.bing.com", "duckduckgo.com.": "safe.duckduckgo.com",
	}
	for n, want := range safe {
		if v := decide(n); v.block || v.safe != want {
			t.Errorf("%s: %+v, want %s", n, v, want)
		}
	}
	for _, n := range []string{"search.brave.com", "www.startpage.com.", "a.b.searx.be", "dns.google.", "images.search.yahoo.com"} {
		if !decide(n).block {
			t.Errorf("%s is not blocked", n)
		}
	}
	for _, n := range []string{"margin.russelldwhite.com.", "mail.google.com", "accounts.google.com", "google.evil.example.com", "notstartpage.com", "en.wikipedia.org", "amazon.com", "brave.com", "com."} {
		if v := decide(n); v != (verdict{}) {
			t.Errorf("%s: %+v, want untouched", n, v)
		}
	}
}

func query(t *testing.T, name string, typ dnsmessage.Type) []byte {
	m := dnsmessage.Message{Header: dnsmessage.Header{ID: 7, RecursionDesired: true}, Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: typ, Class: dnsmessage.ClassINET}}}
	b, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func ask(t *testing.T, name string, typ dnsmessage.Type, up func([]byte) ([]byte, error)) dnsmessage.Message {
	var r dnsmessage.Message
	if err := r.Unpack(answer(query(t, name, typ), up)); err != nil {
		t.Fatal(err)
	}
	if r.ID != 7 || !r.Response {
		t.Fatalf("not an answer to the question: %+v", r.Header)
	}
	return r
}

func TestAnswer(t *testing.T) {
	asked := ""
	up := func(q []byte) ([]byte, error) {
		var m dnsmessage.Message
		if err := m.Unpack(q); err != nil {
			return nil, err
		}
		asked = m.Questions[0].Name.String()
		m.Response = true
		m.Answers = []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: m.Questions[0].Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 9000}, Body: &dnsmessage.AResource{A: [4]byte{1, 2, 3, 4}}}}
		return m.Pack()
	}
	r := ask(t, "www.google.com.", dnsmessage.TypeA, up)
	if asked != googleSafe+"." || len(r.Answers) != 1 || r.Answers[0].Header.Name.String() != "www.google.com." || r.Answers[0].Header.TTL != ttl {
		t.Errorf("safe search: asked %s, got %+v", asked, r.Answers)
	}
	asked = ""
	if r := ask(t, "www.google.com.", dnsmessage.Type(65), up); asked != "" || len(r.Answers) != 0 {
		t.Error("an HTTPS record of a search engine was passed on")
	}
	if r := ask(t, "startpage.com.", dnsmessage.TypeA, up); asked != "" || r.RCode != dnsmessage.RCodeNameError {
		t.Errorf("blocked: asked %q, %v", asked, r.RCode)
	}
	if r := ask(t, "en.wikipedia.org.", dnsmessage.TypeA, up); asked != "en.wikipedia.org." || len(r.Answers) != 1 {
		t.Error("an ordinary site was not passed on")
	}
	down := func([]byte) ([]byte, error) { return nil, errors.New("down") }
	for _, n := range []string{"en.wikipedia.org.", "www.bing.com."} {
		if r := ask(t, n, dnsmessage.TypeA, down); r.RCode != dnsmessage.RCodeServerFailure {
			t.Errorf("%s with the resolver down: %v", n, r.RCode)
		}
	}
	if answer([]byte("junk"), up) != nil {
		t.Error("answered junk")
	}
}

// A lookup made while the network is still coming up waits for it, and has the way out seen to.
func TestPersists(t *testing.T) {
	defer func(p, q time.Duration) { patience, pause = p, q }(patience, pause)
	patience, pause = 400*time.Millisecond, 10*time.Millisecond
	open, asked := false, map[string]bool{}
	up := func(addr string, q []byte) ([]byte, error) {
		asked[addr] = true
		if !open {
			return nil, errors.New("network is unreachable")
		}
		return q, nil
	}
	if r, err := persist([]byte("q"), up, func() { open = true }); err != nil || string(r) != "q" {
		t.Errorf("the way was opened, and still: %v", err)
	}
	open = false
	from := time.Now()
	if _, err := persist([]byte("q"), up, func() {}); err == nil || time.Since(from) > time.Second {
		t.Errorf("did not give up in time: %v after %v", err, time.Since(from))
	}
	for a := range asked {
		if a != "1.1.1.3:53" && a != "1.0.0.3:53" {
			t.Errorf("asked %s", a)
		}
	}
}

func TestWayOut(t *testing.T) {
	const (
		head   = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
		lan    = "wlan0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n" // 192.168.0.0/24
		amazon = "wlan0\tFCC1FBCD\t0100A8C0\t0007\t0\t0\t0\tFFFFFFFF\t0\t0\t0\n" // 205.251.193.252 via 192.168.0.1
		own    = "wlan0\t03010101\t0900A8C0\t0007\t0\t0\t0\tFFFFFFFF\t0\t0\t0\n" // 1.1.1.3 via 192.168.0.9
		all    = "wlan0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
		usb    = "usb0\t000FA8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"
	)
	for _, c := range []struct {
		name, table, resolv, want string
		ours                      bool
	}{
		{"no network", head, "nameserver 192.168.0.1", "", false},
		{"only a cable", head + usb, "nameserver 192.168.15.1", "", false},
		{"just joined", head + lan, "nameserver 192.168.0.1\n", "192.168.0.1", false},
		{"a resolver that is not the router", head + lan + amazon, "nameserver 192.168.0.53", "192.168.0.1", false},
		{"a resolver left from another network", head + lan, "nameserver 10.0.0.7", "192.168.0.1", false},
		{"the filter's own route says nothing of the router", head + lan + own, "nameserver 192.168.0.1", "192.168.0.1", true},
		{"a way out", head + all + lan, "nameserver 192.168.0.1", "", false},
		{"a way out, and the filter's route still there", head + all + lan + own, "nameserver 192.168.0.1", "", true},
	} {
		got, ours := wayOut(routesOf(c.table), c.resolv)
		s := ""
		if got.IsValid() {
			s = got.String()
		}
		if s != c.want || ours != c.ours {
			t.Errorf("%s: %q %v, want %q %v", c.name, s, ours, c.want, c.ours)
		}
	}
}
