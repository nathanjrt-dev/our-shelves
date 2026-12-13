#!/bin/sh
# Our shelves — the shelf display loop.
# Shows the latest "Now reading" picture, checks for a new one every few
# minutes, and only refreshes the screen when the picture has changed.

DIR="$(cd "$(dirname "$0")/.." && pwd)"
. "$DIR/config.sh"
CHECK_MINUTES=${CHECK_MINUTES:-5}
IMG="$DIR/current.png"
NEW="/tmp/ourshelves_new.png"
LOG="$DIR/log.txt"

log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"
  if [ "$(wc -l < "$LOG")" -gt 400 ]; then tail -n 200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi
}

say() { eips -c 2>/dev/null; eips 3 18 "$1" 2>/dev/null; }

show() { eips -f -g "$IMG" 2>/dev/null || eips -g "$IMG" 2>/dev/null; }

wifi_on() {
  lipc-set-prop com.lab126.wifid enable 1 2>/dev/null
  i=0
  while [ $i -lt 30 ]; do
    [ "$(lipc-get-prop com.lab126.wifid cmState 2>/dev/null)" = "CONNECTED" ] && return 0
    sleep 1; i=$((i + 1))
  done
  return 1
}

fetch() {
  rm -f "$NEW" /tmp/ourshelves_err
  HTTP_URL=$(echo "$IMAGE_URL" | sed 's#^https://#http://#')
  # Try the secure address first; this old Kindle may not know newer
  # certificates, so fall back to unverified, then to plain http.
  for try in "curl -fsSL --max-time 40" "curl -fsSLk --max-time 40" "curl -fsSL --max-time 40 http"; do
    case "$try" in
      *http) url="$HTTP_URL"; cmd="curl -fsSL --max-time 40" ;;
      *)     url="$IMAGE_URL"; cmd="$try" ;;
    esac
    $cmd -o "$NEW" "$url" 2>/tmp/ourshelves_err
    rc=$?
    if [ $rc -eq 0 ] && [ -s "$NEW" ] && [ "$(wc -c < "$NEW")" -gt 1000 ]; then
      [ "$try" != "curl -fsSL --max-time 40" ] && log "got it with: $try"
      return 0
    fi
    log "  $try -> exit $rc $(head -c 160 /tmp/ourshelves_err | tr '\n' ' ')"
  done
  wget -q -T 40 -O "$NEW" "$HTTP_URL" 2>/tmp/ourshelves_err && [ -s "$NEW" ] && { log "got it with: wget http"; return 0; }
  log "  wget http -> $(head -c 160 /tmp/ourshelves_err | tr '\n' ' ')"
  return 1
}

# Is the shelf display switched on in the app (Settings -> Shelf Kindle)?
# Prints "off" only when the app clearly says so; any problem counts as "on".
switch_state() {
  SURL=$(echo "$IMAGE_URL" | sed 's#\.png$#.txt#')
  SHTTP=$(echo "$SURL" | sed 's#^https://#http://#')
  r=$(curl -fsS --max-time 20 "$SURL" 2>/dev/null || curl -fsSk --max-time 20 "$SURL" 2>/dev/null || curl -fsS --max-time 20 "$SHTTP" 2>/dev/null)
  [ "$r" = "off" ] && echo off || echo on
}

# Give the Kindle back: its normal interface, sleep screen and all.
hand_back() {
  log "$1"
  rm -f /tmp/ourshelves.pid
  lipc-set-prop com.lab126.powerd preventScreenSaver 0 2>/dev/null
  if [ "$GUI_STOPPED" = 1 ]; then
    eips -c 2>/dev/null
    start lab126_gui 2>/dev/null || start framework 2>/dev/null || /etc/init.d/framework start 2>/dev/null
  fi
  exit 0
}

battery_note() {
  b=$(gasgauge-info -c 2>/dev/null | tr -dc '0-9')
  if [ -n "$b" ] && [ "$b" -lt 15 ]; then
    eips 2 1 "Battery ${b}% - please plug me in" 2>/dev/null
  fi
}

if [ -z "$IMAGE_URL" ]; then say "Our shelves: run setup first (no picture address)."; exit 1; fi

log "starting (curl: $(command -v curl || echo none), wget: $(command -v wget || echo none))"
GUI_STOPPED=0
# If it's switched off in the app, leave the Kindle as a normal Kindle.
if wifi_on && [ "$(switch_state)" = "off" ]; then hand_back "switched off in the app, so not starting"; fi
# Keep the Kindle's own sleep screen away, then stop its interface so
# nothing draws over the shelf picture.
lipc-set-prop com.lab126.powerd preventScreenSaver 1 2>/dev/null
stop lab126_gui 2>/dev/null || stop framework 2>/dev/null || /etc/init.d/framework stop 2>/dev/null
GUI_STOPPED=1
sleep 5

if [ -s "$IMG" ]; then show; else say "Our shelves: fetching the latest picture..."; fi

fails=0
while true; do
  if wifi_on && [ "$(switch_state)" = "off" ]; then hand_back "switched off in the app: back to the normal Kindle"; fi
  if wifi_on && fetch; then
    fails=0
    if ! cmp -s "$NEW" "$IMG"; then
      mv "$NEW" "$IMG"
      show
      log "new picture shown"
    fi
  else
    fails=$((fails + 1))
    log "couldn't get the picture (attempt $fails, wifi: $(lipc-get-prop com.lab126.wifid cmState 2>/dev/null))"
    [ ! -s "$IMG" ] && say "Our shelves: can't reach the internet. Will keep trying."
  fi
  battery_note
  # Retry quickly at first if it hasn't worked yet
  if [ $fails -gt 0 ] && [ $fails -lt 5 ]; then sleep 30; else sleep $((CHECK_MINUTES * 60)); fi
done
