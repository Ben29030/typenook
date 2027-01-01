#!/bin/bash
# Mac: übersetzt den aktuellen oder angegebenen Projektordner und zeigt Fehler. Für KI-Werkzeuge, siehe LIESMICH.txt.
HIER="$(cd "$(dirname "$0")" && pwd)" || exit 2
exec "$HIER/node/bin/node" "$HIER/starter.mjs" kompilieren "$@"
