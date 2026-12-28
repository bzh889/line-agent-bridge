#!/bin/sh
# Wake command for pickup.mjs. It turns any command-line program into an agent.
#
#   AGENT_WAKE_CMD='sh agent/examples/cli-agent.sh' ANSWER_CMD='YOUR_AGENT_CLI' \
#     node --env-file=.env agent/pickup.mjs
#
# pickup.mjs runs this script once for each item, with the item as JSON on stdin.
# ANSWER_CMD is any shell command that reads the question on stdin and prints the answer.
set -eu
here=$(dirname "$0")
item=$(cat)
field() { printf '%s' "$item" | node -pe "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1 ?? ''"; }
id=$(field id)
kind=$(field kind)

# join and leave cannot be replied to. Acknowledge them so they leave the queue.
if [ "$kind" != message ]; then
  exec node "$here/../reply.mjs" "$id" --ack "$kind"
fi

answer=$(field text | sh -c "$ANSWER_CMD")
exec node "$here/../reply.mjs" "$id" "$answer"
