#!/bin/bash
# Mac: zeigt offene Kommentare und Vorschläge des Projektordners. Für KI-Werkzeuge, siehe LIESMICH.txt.
HIER="$(cd "$(dirname "$0")" && pwd)" || exit 2
exec "$HIER/node/bin/node" "$HIER/starter.mjs" kommentare "$@"
