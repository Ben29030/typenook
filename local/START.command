#!/bin/bash
# Mac: Start per Doppelklick. Nutzt das mitgelieferte Node, sonst ein installiertes ab Version 22.
cd "$(dirname "$0")" || exit 1
for NODE in ../node/bin/node "$(command -v node)" /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -x "$NODE" ] && exec "$NODE" start.mjs
done
echo "Node fehlt. Bitte Node ab Version 22 bereitstellen."
exit 1
