// Margin on a Kindle: the book's sections with their questions, and Practice, in a window of its own.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
)

func main() {
	home := flag.String("home", "/mnt/us/margin", "settings and cache")
	private := flag.String("private", "/var/local/margin", "where the login is kept (not on the USB drive)")
	fonts := flag.String("fonts", "/usr/java/lib/fonts", "font folders, separated by colons")
	flag.Parse()
	log.SetFlags(log.LstdFlags)
	debug.SetMemoryLimit(180 << 20)

	file := filepath.Join(*home, "config.json")
	conf := config{Server: "https://margin.russelldwhite.com", Size: 48}
	if b, err := os.ReadFile(file); err == nil {
		if err := json.Unmarshal(b, &conf); err != nil {
			log.Printf("%s: %v", file, err)
		}
	}
	conf.Size = max(36, min(76, conf.Size))
	api, err := newClient(conf.Server, conf.Token, *private)
	if err == nil {
		var scr screen
		if scr, err = openX(); err == nil {
			k := &kit{fonts: newFonts(strings.Split(*fonts, ":")...), core: newCore(filepath.Join(*home, "cache"))}
			go k.core.warm()
			a := newApp(scr, k, api, conf)
			a.save = func(c config) {
				b, _ := json.MarshalIndent(c, "", "  ")
				if err := os.WriteFile(file, append(b, '\n'), 0o644); err != nil {
					log.Printf("settings: %v", err)
				}
			}
			a.start()
			a.run()
			scr.close()
			return
		}
	}
	fmt.Fprintln(os.Stderr, "margin:", err)
	os.Exit(1)
}
