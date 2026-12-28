#!/bin/sh
# Put the app, and its plugin for KOReader where that is installed, on a Kindle over SSH:
# device/install.sh root@<address>. Run by `pixi run install-app <address>`.
set -e
cd "$(dirname "$0")/.."
to=$1
[ -n "$to" ] || { echo "usage: device/install.sh root@<the Kindle's address>" >&2; exit 2; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/margin" "$tmp/documents"
cp build/margin "$tmp/margin/margin"
sed "s#@ICON@#data:image/png;base64,$(base64 -w0 device/icon.png)#" device/margin.sh > "$tmp/documents/margin.sh"
# Beside the old one, then in its place: a running program's file cannot be written to.
cp -r koreader/margin.koplugin "$tmp/margin.koplugin"
tar -C "$tmp" -cf - margin documents margin.koplugin | ssh "$to" '
set -e
mkdir -p /mnt/us/margin/new /var/local/margin
tar -C /mnt/us/margin/new -xf -
mv -f /mnt/us/margin/new/margin/margin /mnt/us/margin/margin
mv -f /mnt/us/margin/new/documents/margin.sh /mnt/us/documents/margin.sh
plugins=/mnt/us/koreader/plugins
if [ -d $plugins ]; then
    rm -rf $plugins/margin.koplugin
    mv /mnt/us/margin/new/margin.koplugin $plugins/margin.koplugin
    echo "KOReader has the action Open Margin once it is started again."
fi
rm -r /mnt/us/margin/new
chmod 755 /mnt/us/margin/margin'
echo "Installed. Open Margin from the library."
