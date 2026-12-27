package main

import (
	"errors"
	"testing"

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
