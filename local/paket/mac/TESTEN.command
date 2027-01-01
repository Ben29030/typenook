#!/bin/bash
# Mac: führt die automatischen Tests aus und schreibt BERICHT.txt. Sendet nichts.
HIER="$(cd "$(dirname "$0")" && pwd)" || exit 2
exec "$HIER/node/bin/node" "$HIER/starter.mjs" testen "$@"
