package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// A reply that breaks off is picked up again from the server, which goes on writing it.
func TestReplyBreaksOff(t *testing.T) {
	var sent map[string]any
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, evs ...string) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, e := range evs {
			fmt.Fprintf(w, ": keep-alive\n\nevent: x\ndata: %s\n\n", e)
		}
	}
	user := `{"id":1,"role":"user","text":"why","passages":[],"question":null}`
	mux.HandleFunc("GET /api/chats/usage", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"has_key":true}`) })
	mux.HandleFunc("POST /api/chats", func(w http.ResponseWriter, q *http.Request) {
		json.NewDecoder(q.Body).Decode(&sent)
		fmt.Fprint(w, `{"id":7,"title":"New chat","messages":[]}`)
	})
	mux.HandleFunc("POST /api/chats/7/messages", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, `{"type":"user","message":`+user+`}`, `{"type":"delta","text":"One.\n\nTw"}`)
	})
	mux.HandleFunc("GET /api/chats/7", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `{"id":7,"title":"Why","messages":[`+user+`],"reply":{"text":"One.\n\nTw"}}`)
	})
	mux.HandleFunc("GET /api/chats/7/stream", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, `{"type":"user","message":`+user+`}`, `{"type":"delta","text":"One.\n\nTwo."}`, `{"type":"done","message":{"id":2,"role":"assistant","text":"One.\n\nTwo."}}`, `{"type":"end"}`)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	r := newRig(t, srv.URL, t.TempDir())
	v := r.newChat(map[string]any{"unit_id": 3, "chapter": 9})
	r.showChat(v, false)
	r.settle()
	v.field.text = "why"
	v.send()
	r.settle()
	if len(v.c.Messages) != 2 || v.c.Messages[1].Text != "One.\n\nTwo." || v.busy {
		t.Fatalf("%+v", v.c.Messages)
	}
	if len(sent) != 1 || sent["unit_id"] != 3.0 {
		t.Fatalf("made with %v", sent)
	}
}

func TestStopAndLimit(t *testing.T) {
	r := newRig(t, mock(t), t.TempDir())
	r.openSection()
	r.must("menu")
	r.must("Ask Claude")
	v := r.top().(*chatView)
	v.field.text = "Tell me about it"
	v.send()
	for end := time.After(20 * time.Second); v.c == nil || len(v.c.Messages) == 0; {
		select {
		case f := <-r.todo:
			f()
		case <-end:
			t.Fatal("not sent")
		}
	}
	r.render()
	r.shot("writing")
	r.must("Stop") // and waits for the end
	if m := v.c.Messages[len(v.c.Messages)-1]; m.Role != "assistant" || !m.Stopped {
		t.Fatalf("%+v", m)
	}
	v.usage = &chatUsage{}
	r.render()
	r.shot("no-key")
	if slices.Contains(r.names(), "Send") || !strings.Contains(v.blocked(), "API key") {
		t.Fatal("can send without a key")
	}
}
