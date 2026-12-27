package main

import "strings"

// What is answered differently from the family resolver. The resolver (Cloudflare for Families) already
// refuses adult and malware hosts; this adds what it cannot: safe search held on for the engines that offer a
// host for it, and the engines that do not offer one blocked, with the usual ways round a DNS filter.

// safeHosts: a search engine's host -> the host whose addresses serve it with safe search locked on.
var safeHosts = map[string]string{
	"bing.com":             "strict.bing.com",
	"www.bing.com":         "strict.bing.com",
	"duckduckgo.com":       "safe.duckduckgo.com",
	"www.duckduckgo.com":   "safe.duckduckgo.com",
	"start.duckduckgo.com": "safe.duckduckgo.com",
	"html.duckduckgo.com":  "safe.duckduckgo.com",
	"lite.duckduckgo.com":  "safe.duckduckgo.com",
}

const googleSafe = "forcesafesearch.google.com"

// blocked: a name here, and everything under it, does not resolve.
var blocked = toSet(`
	search.brave.com search.yahoo.com search.yahoo.co.jp search.aol.com startpage.com ixquick.com ecosia.org
	qwant.com mojeek.com kagi.com baidu.com sogou.com so.com naver.com seznam.cz ask.com dogpile.com
	webcrawler.com metacrawler.com excite.com info.com lycos.com metager.org metager.de presearch.com
	presearch.org gibiru.com searchencrypt.com yippy.com etools.ch searx.be searx.space searx.me
	searxng.site priv.au yandex.com yandex.ru yandex.net ya.ru you.com entireweb.com gigablast.com
	exalead.com search.com infospace.com mamma.com yep.com stract.com marginalia-search.com
	dns.google dns.google.com cloudflare-dns.com one.one.one.one dns.quad9.net dns9.quad9.net dns10.quad9.net
	dns11.quad9.net doh.opendns.com dns.nextdns.io dns.adguard.com dns.adguard-dns.com unfiltered.adguard-dns.com
	doh.cleanbrowsing.org dns.controld.com freedns.controld.com doh.mullvad.net dns.mullvad.net
	use-application-dns.net
	croxyproxy.com proxysite.com hide.me hidemyass.com kproxy.com blockaway.net translate.goog
`)

func toSet(s string) map[string]bool {
	m := map[string]bool{}
	for _, f := range strings.Fields(s) {
		m[f] = true
	}
	return m
}

type verdict struct {
	block bool
	safe  string // answer with this host's addresses
}

// decide what to do with a name (any case, with or without the final dot).
func decide(name string) verdict {
	n := strings.ToLower(strings.TrimSuffix(name, "."))
	for d := n; d != ""; {
		if blocked[d] {
			return verdict{block: true}
		}
		i := strings.IndexByte(d, '.')
		if i < 0 {
			break
		}
		d = d[i+1:]
	}
	if s, ok := safeHosts[n]; ok {
		return verdict{safe: s}
	}
	if isGoogleSearch(n) {
		return verdict{safe: googleSafe}
	}
	return verdict{}
}

// isGoogleSearch: google.<tld>, www.google.<tld>, images.google.<tld>, for every country's domain (google.de, google.co.uk).
func isGoogleSearch(n string) bool {
	for _, p := range []string{"www.", "images.", "ipv4.", "ipv6."} {
		n = strings.TrimPrefix(n, p)
	}
	rest, ok := strings.CutPrefix(n, "google.")
	if !ok {
		return false
	}
	parts := strings.Split(rest, ".")
	switch len(parts) {
	case 1:
		return len(rest) == 2 || rest == "com" || rest == "cat"
	case 2: // co.uk, com.au
		return (parts[0] == "co" || parts[0] == "com") && len(parts[1]) == 2
	}
	return false
}
