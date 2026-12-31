#!/bin/bash
# Mac: übersetzt den aktuellen oder angegebenen Projektordner und zeigt Fehler. Für KI-Werkzeuge, siehe LIESMICH.txt.
LOCAL="$(cd "$(dirname "$0")" && pwd)" || exit 2
for NODE in "$LOCAL/../node/bin/node" "$(command -v node)" /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -x "$NODE" ] && exec "$NODE" "$LOCAL/kompilieren.mjs" "$@"
done
echo "Node fehlt. Bitte Node ab Version 22.18 bereitstellen." >&2
exit 2
