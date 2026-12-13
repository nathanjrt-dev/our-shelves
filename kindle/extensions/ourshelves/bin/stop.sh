#!/bin/sh
# Stops the shelf display and brings the normal Kindle back.
# Other ways back: switch off Settings -> Shelf Kindle in the app, or restart the Kindle twice in a row.
[ -f /tmp/ourshelves.pid ] && kill "$(cat /tmp/ourshelves.pid)" 2>/dev/null
rm -f /tmp/ourshelves.pid
lipc-set-prop com.lab126.powerd preventScreenSaver 0 2>/dev/null
start lab126_gui 2>/dev/null || start framework 2>/dev/null || /etc/init.d/framework start 2>/dev/null
