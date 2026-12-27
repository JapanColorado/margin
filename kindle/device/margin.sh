#!/bin/sh
# Name: Margin
# Author: Russell White
# Icon: @ICON@
# DontUseFBInk

# Detached from the library's script launcher, which would otherwise bring the home screen back over the window.
if [ "$1" != "--detached" ]; then
    setsid sh "$0" --detached > /dev/null 2>&1 < /dev/null &
    exit 0
fi

# One Margin at a time: a tap on a running one starts it afresh.
old=$(pidof margin)
[ -n "$old" ] && kill $old && sleep 1

export DISPLAY=:0
log=/mnt/us/margin/margin.log
[ -f "$log" ] && tail -n 200 "$log" > "$log.old" && mv "$log.old" "$log"
exec /mnt/us/margin/margin >> "$log" 2>&1
