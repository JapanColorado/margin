package main

import (
	"encoding/binary"
	"errors"
	"io"
	"log"
	"math/rand/v2"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// upstreams: Cloudflare for Families (malware and adult content refused). Nothing else is ever asked.
var upstreams = []string{"1.1.1.3:53", "1.0.0.3:53"}

const ttl = 60

// answer one query packet; nil when it is not a query that can be answered at all.
func answer(q []byte, ask func([]byte) ([]byte, error)) []byte {
	var p dnsmessage.Parser
	h, err := p.Start(q)
	if err != nil || h.Response {
		return nil
	}
	qs, err := p.AllQuestions()
	if err != nil || len(qs) != 1 {
		return reply(h, qs, dnsmessage.RCodeFormatError, nil)
	}
	question := qs[0]
	v := decide(question.Name.String())
	switch {
	case v.block:
		return reply(h, qs, dnsmessage.RCodeNameError, nil)
	case v.safe != "":
		// Only addresses: any other record (HTTPS, SVCB) could carry the engine's own addresses past this.
		if question.Type != dnsmessage.TypeA && question.Type != dnsmessage.TypeAAAA {
			return reply(h, qs, dnsmessage.RCodeSuccess, nil)
		}
		rs, err := lookup(v.safe, question.Type, ask)
		if err != nil {
			return reply(h, qs, dnsmessage.RCodeServerFailure, nil)
		}
		for i := range rs {
			rs[i].Header.Name = question.Name
			rs[i].Header.TTL = ttl
		}
		return reply(h, qs, dnsmessage.RCodeSuccess, rs)
	}
	r, err := ask(q)
	if err != nil {
		return reply(h, qs, dnsmessage.RCodeServerFailure, nil)
	}
	return r
}

func reply(h dnsmessage.Header, qs []dnsmessage.Question, code dnsmessage.RCode, rs []dnsmessage.Resource) []byte {
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: h.ID, Response: true, OpCode: h.OpCode, RecursionDesired: h.RecursionDesired, RecursionAvailable: true, RCode: code},
		Questions: qs,
		Answers:   rs,
	}
	b, err := m.Pack()
	if err != nil {
		return nil
	}
	return b
}

// lookup a host's addresses of one type (its CNAMEs followed by the resolver, and dropped here).
func lookup(host string, t dnsmessage.Type, ask func([]byte) ([]byte, error)) ([]dnsmessage.Resource, error) {
	name, err := dnsmessage.NewName(host + ".")
	if err != nil {
		return nil, err
	}
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: uint16(rand.Uint32()), RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: name, Type: t, Class: dnsmessage.ClassINET}},
	}
	q, err := m.Pack()
	if err != nil {
		return nil, err
	}
	raw, err := ask(q)
	if err != nil {
		return nil, err
	}
	var r dnsmessage.Message
	if err := r.Unpack(raw); err != nil {
		return nil, err
	}
	if r.RCode != dnsmessage.RCodeSuccess {
		return nil, errors.New(r.RCode.String())
	}
	var out []dnsmessage.Resource
	for _, a := range r.Answers {
		if a.Header.Type == t {
			out = append(out, a)
		}
	}
	return out, nil
}

// How long to go on asking, just under the 5 seconds a program's own resolver waits, and the pause between tries.
var patience, pause = 4500 * time.Millisecond, 100 * time.Millisecond

// askUpstream sends a query to the family resolver, over UDP and, for a cut-off answer, TCP. It goes on trying for a
// while, for a network that is still coming up, and after a failure sees to the way there (route.go).
func askUpstream(q []byte) ([]byte, error) { return persist(q, exchange, openWay) }

func persist(q []byte, exchange func(addr string, q []byte) ([]byte, error), mend func()) ([]byte, error) {
	from := time.Now()
	for try := 0; ; try++ {
		r, err := exchange(upstreams[try%len(upstreams)], q)
		if err == nil {
			return r, nil
		}
		if time.Since(from)+pause > patience {
			failed(err)
			return nil, err
		}
		mend()
		time.Sleep(pause)
	}
}

func exchange(addr string, q []byte) ([]byte, error) {
	r, err := exchangeUDP(addr, q)
	if err == nil && len(r) > 2 && r[2]&0x02 != 0 {
		return exchangeTCP(addr, q)
	}
	return r, err
}

var lastFailed atomic.Int64

// failed notes why no answer came, once a minute at most and without the name asked for.
func failed(err error) {
	now := time.Now().Unix()
	if was := lastFailed.Load(); now-was >= 60 && lastFailed.CompareAndSwap(was, now) {
		log.Printf("no answer from the resolver: %v", err)
	}
}

func exchangeUDP(addr string, q []byte) ([]byte, error) {
	c, err := net.DialTimeout("udp", addr, 2*time.Second)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(1500 * time.Millisecond))
	if _, err := c.Write(q); err != nil {
		return nil, err
	}
	buf := make([]byte, 65535)
	for {
		n, err := c.Read(buf)
		if err != nil {
			return nil, err
		}
		if n >= 12 && buf[0] == q[0] && buf[1] == q[1] {
			return buf[:n], nil
		}
	}
}

func exchangeTCP(addr string, q []byte) ([]byte, error) {
	c, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(3 * time.Second))
	if err := writeTCP(c, q); err != nil {
		return nil, err
	}
	return readTCP(c)
}

func readTCP(r io.Reader) ([]byte, error) {
	var n [2]byte
	if _, err := io.ReadFull(r, n[:]); err != nil {
		return nil, err
	}
	b := make([]byte, binary.BigEndian.Uint16(n[:]))
	_, err := io.ReadFull(r, b)
	return b, err
}

func writeTCP(w io.Writer, b []byte) error {
	_, err := w.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(b))), b...))
	return err
}

func serve(listen string) error {
	u, err := net.ListenPacket("udp4", listen)
	if err != nil {
		return err
	}
	t, err := net.Listen("tcp4", listen)
	if err != nil {
		return err
	}
	go func() {
		for {
			c, err := t.Accept()
			if err != nil {
				time.Sleep(100 * time.Millisecond)
				continue
			}
			go func() {
				defer c.Close()
				c.SetDeadline(time.Now().Add(15 * time.Second))
				for {
					q, err := readTCP(c)
					if err != nil {
						return
					}
					r := answer(q, askUpstream)
					if r == nil || writeTCP(c, r) != nil {
						return
					}
				}
			}()
		}
	}()
	pool := sync.Pool{New: func() any { b := make([]byte, 4096); return &b }}
	for {
		b := pool.Get().(*[]byte)
		n, from, err := u.ReadFrom(*b)
		if err != nil {
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go func() {
			defer pool.Put(b)
			if r := answer((*b)[:n], askUpstream); r != nil {
				u.WriteTo(r, from)
			}
		}()
	}
}
