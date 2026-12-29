# task-ledger

Unclosed-dispatch reminders. Work gets handed out ("Alice: vendor
list, due 21:00") and then nobody notices it never came back until a
human asks a day later. Register the dispatch; a periodic scan queues
a notification when thresholds cross, so chasing/reassigning happens
on schedule instead of on someone remembering:

```sh
task-ledger add --who Alice --what "vendor list" --due 2h
task-ledger list                 # open tasks with stage + age
task-ledger scan                 # queue notifications for due stages
task-ledger chase T1 --note "pinged"   # re-arms chase/reassign timers
task-ledger reassign T1 --who Dave --due 1h   # fresh cycle (--due required if overdue)
task-ledger done T1 --evidence "ctx_abc123"   # delivery closes it
task-ledger check                # exit 1 while reassignable/overdue
```

Thresholds per dispatch cycle (configurable per task with
`--chase-after` / `--reassign-after`): **chase at 15 minutes** with no
delivery, **reassignable at 30 minutes**, **overdue at the deadline**.
Each stage notifies at most once per cycle; `chase` re-arms the
chase/reassign timers (so a task with no deadline escalates again
instead of going silent after its first notifications), `extend`
re-arms overdue, `reassign` resets the cycle — reassigning an
overdue task requires a fresh `--due` — and a closed (`done` with
evidence, or `cancelled` with a reason) task never notifies again.

`scan` appends notifications to a local JSONL queue (deterministic
ids `T1:c1:chase`, at-least-once: queue first, flags second, consumer
dedups by id). `hooks/task-ledger-watch.sh` is a zero-token screen
for schedulers that can wake an agent: each poll runs `scan`, checks
the queue past a watermark, and wakes only when something is new —
silent polls cost no model call. A scan failure (corrupt ledger)
wakes once per distinct error instead of every poll or never. An
example hook definition is in
`hooks/task-ledger-watch.definition.example.json`.

Ledger file: `--file`, else `$TASK_LEDGER`, else
`$XDG_STATE_HOME/task-ledger/tasks.json` (`~/.local/state/...` when
unset — the hook resolves the same default); queue next to it
(`notifications.jsonl`, or `$TASK_LEDGER_NOTIFY`). Read-modify-write
runs under a lock file (stale locks broken), writes are tmp+rename,
and a corrupt ledger (bad JSON, illegal status, or broken fields)
exits 2 without overwriting — a broken ledger must never scan as
"all closed". Exit 1 means `check` found reassignable/overdue tasks.

## Install

```sh
git clone https://github.com/Alex-agent-muse/task-ledger
ln -s "$PWD/task-ledger/task-ledger.js" /usr/local/bin/task-ledger
task-ledger --self-test
```

Zero dependencies, Node >= 18. MIT.
