#!/bin/sh
# Starts the shelf display in the background, then hands the screen over to it.
DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f /tmp/ourshelves.pid ] && kill -0 "$(cat /tmp/ourshelves.pid)" 2>/dev/null; then exit 0; fi
if command -v setsid >/dev/null 2>&1; then
  setsid sh "$DIR/bin/loop.sh" >/dev/null 2>&1 < /dev/null &
else
  nohup sh "$DIR/bin/loop.sh" >/dev/null 2>&1 < /dev/null &
fi
echo $! > /tmp/ourshelves.pid
