// margin-filter: the Kindle's web filter. Every DNS lookup made on the device, by the system browser, Margin or
// anything else, is sent by the firewall to this program, which asks Cloudflare for Families (adult and malware
// hosts refused), holds safe search on, and blocks search engines without it (policy.go).
//
// It fails closed: the firewall rules stay when the program stops, so names stop resolving; nothing falls back to
// an unfiltered resolver. The rules are checked again and again (every 20 seconds once up), since the system rewrites its firewall when
// Wi-Fi restarts. `margin-filter off` removes them.
package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"
)

const port = "5354"

// Resolvers that would answer DNS over HTTPS by address, with no lookup to refuse.
var dohAddresses = "1.1.1.1,1.0.0.1,1.1.1.2,1.0.0.2,8.8.8.8,8.8.4.4,9.9.9.9,9.9.9.10,149.112.112.112,149.112.112.10,208.67.222.222,208.67.220.220,94.140.14.140,94.140.14.141,76.76.2.0,76.76.10.0"

type rule struct{ cmd, table, spec string }

func rules() []rule {
	rs := []rule{}
	for _, p := range []string{"udp", "tcp"} {
		rs = append(rs,
			rule{"iptables", "nat", "-d 1.1.1.3 -p " + p + " --dport 53 -j ACCEPT"},
			rule{"iptables", "nat", "-d 1.0.0.3 -p " + p + " --dport 53 -j ACCEPT"},
			rule{"iptables", "nat", "-p " + p + " --dport 53 -j REDIRECT --to-ports " + port},
			rule{"iptables", "filter", "-p " + p + " --dport 853 -j REJECT"},
			// No address translation for IPv6 in this kernel: plain refusal, and the resolver falls back to IPv4.
			rule{"ip6tables", "filter", "-p " + p + " --dport 53 -j REJECT"},
			rule{"ip6tables", "filter", "-p " + p + " --dport 853 -j REJECT"},
		)
	}
	return append(rs, rule{"iptables", "filter", "-d " + dohAddresses + " -p tcp --dport 443 -j REJECT"})
}

const chain = "MARGIN_FILTER"

func run(cmd string, args ...string) error {
	out, err := exec.Command("/usr/sbin/"+cmd, append([]string{"-w"}, args...)...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %v: %s", cmd, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

var tables = [][2]string{{"iptables", "nat"}, {"iptables", "filter"}, {"ip6tables", "filter"}}

// rulesOn puts the rules in a chain of their own, reached first from OUTPUT; nothing of the system's is changed.
func rulesOn() error {
	for _, t := range tables {
		if run(t[0], "-t", t[1], "-C", "OUTPUT", "-j", chain) == nil {
			continue
		}
		run(t[0], "-t", t[1], "-N", chain) // may exist already
		if err := run(t[0], "-t", t[1], "-F", chain); err != nil {
			return err
		}
		for _, r := range rules() {
			if r.cmd == t[0] && r.table == t[1] {
				if err := run(r.cmd, append([]string{"-t", r.table, "-A", chain}, strings.Fields(r.spec)...)...); err != nil {
					return err
				}
			}
		}
		if err := run(t[0], "-t", t[1], "-I", "OUTPUT", "1", "-j", chain); err != nil {
			return err
		}
	}
	return nil
}

func rulesOff() {
	for _, t := range tables {
		for run(t[0], "-t", t[1], "-D", "OUTPUT", "-j", chain) == nil {
		}
		run(t[0], "-t", t[1], "-F", chain)
		run(t[0], "-t", t[1], "-X", chain)
	}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "off" {
		rulesOff()
		return
	}
	go func() {
		for last, n := "", 0; ; n++ {
			// Often at first: the system loads its own firewall while it starts.
			if n > 60 {
				time.Sleep(20 * time.Second)
			} else if n > 0 {
				time.Sleep(2 * time.Second)
			}
			now := ""
			if err := rulesOn(); err != nil {
				now = err.Error()
			}
			if now != "" && now != last {
				log.Print(now)
			}
			last = now
			openWay()
		}
	}()
	log.Fatal(serve("127.0.0.1:" + port))
}
