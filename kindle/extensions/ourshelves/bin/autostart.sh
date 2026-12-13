#!/bin/sh
# on  = the Kindle goes to the shelf display every time it starts up
# off = it starts up as a normal Kindle
#
# Ways back to the normal Kindle while start-up is on:
#  - switch off Settings -> Shelf Kindle in the app (the Kindle follows within a few minutes), or
#  - restart it twice in a row: hold the power button ~20 seconds until it restarts,
#    wait for it to finish starting up, then do it again. It stays a normal Kindle
#    until the next restart.
DIR="$(cd "$(dirname "$0")/.." && pwd)"
JOB=/etc/upstart/ourshelves.conf
mntroot rw 2>/dev/null
if [ "$1" = "on" ]; then
  cat > "$JOB" <<CONF
# Our shelves: start the shelf display once the Kindle has finished starting up
start on started lab126_gui or started framework
task
script
  [ -f /mnt/us/ourshelves_off ] && exit 0
  # Restarted twice within 10 minutes? Then stay a normal Kindle this time.
  STAMP=/mnt/us/.ourshelves_boot
  now=\$(date +%s)
  last=\$(cat \$STAMP 2>/dev/null || echo 0)
  gap=\$((now - last))
  if [ \$gap -ge 0 ] && [ \$gap -lt 600 ]; then
    rm -f \$STAMP
    echo "\$(date '+%Y-%m-%d %H:%M:%S') restarted twice: staying a normal Kindle" >> $DIR/log.txt
    exit 0
  fi
  echo \$now > \$STAMP
  # A minute and a half to use the Kindle (or KUAL) before the shelf takes over
  sleep 90
  sh $DIR/bin/start.sh
end script
CONF
  eips 2 2 "Our shelves will start by itself from now on." 2>/dev/null
else
  rm -f "$JOB"
  eips 2 2 "Our shelves start-up is off." 2>/dev/null
fi
mntroot ro 2>/dev/null
