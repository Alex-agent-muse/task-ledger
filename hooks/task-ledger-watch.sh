#!/usr/bin/env bash
# task-ledger-watch: zero-token screen for unclosed dispatched tasks.
#
# Each poll: run `task-ledger scan` (appends chase/reassignable/overdue
# notifications to the local queue), then check the queue past a
# watermark. New entries -> wake the dispatcher with them as payload.
# Nothing new -> silent, no model call. A scan failure (corrupt
# ledger, lock held) wakes once per distinct error, not every poll.
#
# Written for the Muse hook runtime ($HATCH_HOOK_RUNTIME provides
# wake/silent/log); adapt those three calls for another scheduler.
# Env overrides: TASK_LEDGER_BIN, TASK_LEDGER (ledger file),
# TASK_LEDGER_NOTIFY (queue), TASK_LEDGER_WATERMARK.
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

BIN="${TASK_LEDGER_BIN:-task-ledger}"
# Default must match the CLI: $XDG_STATE_HOME/task-ledger/tasks.json
LEDGER="${TASK_LEDGER:-${XDG_STATE_HOME:-$HOME/.local/state}/task-ledger/tasks.json}"
QUEUE="${TASK_LEDGER_NOTIFY:-$(dirname "$LEDGER")/notifications.jsonl}"
WATERMARK="${TASK_LEDGER_WATERMARK:-$(dirname "$LEDGER")/notify-watermark}"
ERRSTATE="$(dirname "$LEDGER")/scan-error-hash"

mkdir -p "$(dirname "$LEDGER")"

if ! scan_out=$("$BIN" scan --file "$LEDGER" --notify "$QUEUE" 2>&1); then
  hash=$(printf '%s' "$scan_out" | cksum | cut -d' ' -f1)
  if [ "$(cat "$ERRSTATE" 2>/dev/null || true)" != "$hash" ]; then
    printf '%s\n' "$hash" > "$ERRSTATE"
    wake "task-ledger scan failed" \
      "$(python3 -c 'import json,sys; print(json.dumps({"error": sys.argv[1]}))' "$scan_out")"
  else
    silent "task-ledger scan still failing (already reported)" '{}'
  fi
  exit 0
fi
rm -f "$ERRSTATE"

out=$(python3 - "$QUEUE" "$WATERMARK" <<'PY'
import json, sys
queue, wm_file = sys.argv[1], sys.argv[2]
try:
    lines = open(queue, encoding='utf-8').read().splitlines()
except FileNotFoundError:
    lines = []
try:
    wm = int(open(wm_file).read().strip() or 0)
except Exception:
    wm = 0
if wm > len(lines):  # queue rotated/truncated: restart from 0
    wm = 0
new, seen = [], set()
for line in lines[wm:]:
    line = line.strip()
    if not line:
        continue
    try:
        entry = json.loads(line)
    except Exception:
        entry = {"type": "unparsed", "text": line}
    # At-least-once queue: a crash between append and flag-save can
    # re-append the same deterministic id; deliver it once.
    eid = entry.get("id")
    if eid and eid in seen:
        continue
    if eid:
        seen.add(eid)
    new.append(entry)
print(json.dumps({"new_count": len(new), "entries": new,
                  "queue_lines": len(lines)}, ensure_ascii=False))
PY
) || { log "check_failed" '{}'; silent "check failed" '{}'; exit 0; }

count=$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["new_count"])')
if [ "$count" -gt 0 ]; then
  # wake is terminal: advance watermark after payload is computed,
  # immediately before the wake output
  total=$(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["queue_lines"])')
  printf '%s\n' "$total" > "$WATERMARK"
  wake "unclosed dispatched tasks" "$out"
else
  silent "no unclosed-task notifications" "$out"
fi
