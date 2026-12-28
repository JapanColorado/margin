package main

import (
	"encoding/binary"
	"encoding/hex"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"sync"
)

// The Kindle gives itself a way out of a network (a default route) only once its check for the internet has passed,
// and that check begins with a lookup. The network's own resolver could answer it without one; the family resolver,
// which is outside, cannot be reached. So until there is a default route, the filter adds a route to the family
// resolver's two addresses and nothing else, by the network's router. It is taken away once there is a default route.

const wifi = "wlan0"

type route struct {
	dest, via netip.Addr
	bits      int
}

// routesOf reads /proc/net/route: the Wi-Fi's routes. Addresses there are hexadecimal, lowest byte first.
func routesOf(table string) []route {
	var out []route
	for _, line := range strings.Split(table, "\n") {
		f := strings.Fields(line)
		if len(f) < 8 || f[0] != wifi {
			continue
		}
		dest, ok1 := hexAddr(f[1])
		via, ok2 := hexAddr(f[2])
		mask, ok3 := hexAddr(f[7])
		if !ok1 || !ok2 || !ok3 {
			continue
		}
		m, bits := binary.BigEndian.Uint32(mask.AsSlice()), 0
		for ; m&(1<<31) != 0; m <<= 1 {
			bits++
		}
		out = append(out, route{dest, via, bits})
	}
	return out
}

func hexAddr(s string) (netip.Addr, bool) {
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != 4 {
		return netip.Addr{}, false
	}
	return netip.AddrFrom4([4]byte{b[3], b[2], b[1], b[0]}), true
}

func isUpstream(a netip.Addr) bool {
	for _, u := range upstreams {
		if a.String()+":53" == u {
			return true
		}
	}
	return false
}

// wayOut decides from the routes and resolv.conf: the router to reach the family resolver by (none when there is a
// default route, or no network), and whether routes of the filter's own are there.
func wayOut(rs []route, resolv string) (router netip.Addr, ours bool) {
	var net netip.Prefix
	var via netip.Addr
	open := false
	for _, r := range rs {
		switch {
		case r.bits == 0:
			open = true
		case r.bits == 32 && isUpstream(r.dest):
			ours = true
		case !r.via.IsUnspecified():
			via = r.via // one the system added for its own check: certainly the router
		case r.bits < 32:
			net = netip.PrefixFrom(r.dest, r.bits)
		}
	}
	if open || !net.IsValid() {
		return netip.Addr{}, ours
	}
	if via.IsValid() {
		return via, ours
	}
	// Nearly always the router is the network's resolver too; failing that, the network's first address.
	for _, line := range strings.Split(resolv, "\n") {
		if f := strings.Fields(line); len(f) == 2 && f[0] == "nameserver" {
			if a, err := netip.ParseAddr(f[1]); err == nil && net.Contains(a) {
				return a, ours
			}
		}
	}
	return net.Addr().Next(), ours
}

var wayLock sync.Mutex

// openWay puts the routes in step with the network as it is now.
func openWay() {
	wayLock.Lock()
	defer wayLock.Unlock()
	table, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return
	}
	resolv, _ := os.ReadFile("/etc/resolv.conf")
	router, ours := wayOut(routesOf(string(table)), string(resolv))
	for _, u := range upstreams {
		host := strings.TrimSuffix(u, ":53") + "/32"
		if router.IsValid() {
			ip("route", "replace", host, "via", router.String(), "dev", wifi)
		} else if ours {
			ip("route", "del", host, "dev", wifi)
		}
	}
}

func ip(args ...string) {
	for _, p := range []string{"/sbin/ip", "/usr/sbin/ip", "/bin/ip", "/usr/bin/ip"} {
		if _, err := os.Stat(p); err == nil {
			exec.Command(p, args...).Run()
			return
		}
	}
}
