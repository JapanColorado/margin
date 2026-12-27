package main

import (
	"os"
	"testing"
)

// LIVE=https://<server>: the real login page still has the form the app fills in. Nothing is submitted.
func TestLiveLoginPage(t *testing.T) {
	server := os.Getenv("LIVE")
	if server == "" {
		t.Skip("LIVE is not set")
	}
	c, err := newClient(server, "", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.send("GET", "/api/today", nil); err != errSignedOut {
		t.Errorf("signed out, the API answers %v", err)
	}
	p, err := loginPage(c.loginHTTP(), "GET", server+"/api/health", nil)
	if err != nil {
		t.Fatal(err)
	}
	f := p.form("email")
	if f == nil {
		t.Fatal("no form with an email field")
	}
	t.Log(f.action.Host, f.action.Path)
}
