#!/usr/bin/env node
// task-ledger — unclosed-dispatch reminders.
//
// Why: work gets dispatched ("Alice: vendor list, due 21:00")
// and then nobody notices it never came back until a human asks a day
// later. A ledger can: register who/what/deadline at dispatch time,
// and a periodic zero-token scan appends a notification to a local
// queue when a task crosses a threshold — chase at 15 minutes,
// reassignable at 30 minutes, overdue at its deadline. A hook script
// (hooks/task-ledger-watch.sh) screens the queue and wakes the
// dispatcher only when there is something new; delivery closes the
// loop with evidence, so closed tasks never notify again.
//
// Usage:
//   task-ledger add --who Alice --what "vendor list" --due 2h
//   task-ledger list [--open|--all] [--json]
//   task-ledger scan [--now <iso>] [--notify <queue.jsonl>]
//   task-ledger chase <id> [--note <text>]   # re-arms timers
//   task-ledger reassign <id> --who Dave [--due 1h]
//   task-ledger extend <id> --due 3h
//   task-ledger done <id> --evidence <url|text>
//   task-ledger cancel <id> --note <reason>
//   task-ledger check     # exit 1 while anything reassignable/overdue
//   task-ledger status
//
// Ledger file: --file, else $TASK_LEDGER, else
// $XDG_STATE_HOME/task-ledger/tasks.json (~/.local/state/...).
// Notification queue: --notify, else $TASK_LEDGER_NOTIFY, else
// notifications.jsonl next to the ledger file.
// Exit: 0 ok; 1 check found reassignable/overdue open tasks;
// 2 usage error (unknown flag, missing value, corrupt ledger,
// illegal status) — a scan that checked nothing because the ledger
// is broken must never look like "all closed". A *missing* ledger is
// the one exception for scan/list: nothing registered yet is a
// legitimate empty state for the hook, so scan stays silent; check
// still exits 2 there.

'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const TASK_STATUSES = ['open', 'done', 'cancelled'];
const DEFAULT_CHASE_MS = 15 * 60 * 1000;
const DEFAULT_REASSIGN_MS = 30 * 60 * 1000;

// Throw, don't process.exit: fail() is called inside withLock, and
// process.exit would skip the finally that releases the lock, wedging
// every later command behind a fresh lock file. main() catches and
// exits 2.
function fail(msg) {
  const e = new Error(msg);
  e.usage = true;
  throw e;
}

function ledgerPath(opts) {
  if (opts.file) return opts.file;
  if (process.env.TASK_LEDGER) return process.env.TASK_LEDGER;
  const state = process.env.XDG_STATE_HOME ||
    path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'task-ledger', 'tasks.json');
}

function queuePath(opts, file) {
  return opts.notify || process.env.TASK_LEDGER_NOTIFY ||
    path.join(path.dirname(file), 'notifications.jsonl');
}

// ------------------------------------------------------------- storage
function loadLedger(file, { create = false, missingOk = false } = {}) {
  if (!fs.existsSync(file)) {
    if (create) return { version: 1, nextId: 1, tasks: [] };
    if (missingOk) return null;
    fail(`ledger not found: ${file} (register a task first)`);
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    fail(`cannot read ledger ${file}: ${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    // A corrupt ledger is not an empty ledger: refuse, never overwrite.
    fail(`ledger ${file} is not valid JSON (${e.message}); fix or move it aside, not overwriting`);
  }
  const bad = why => fail(`ledger ${file} ${why}; not overwriting`);
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      data.version !== 1 || !Array.isArray(data.tasks) ||
      !Number.isInteger(data.nextId) || data.nextId < 1) {
    bad('has unexpected shape (version/nextId/tasks)');
  }
  // Validate every field the commands rely on, not just status: a
  // hand-edited ledger missing `notified` used to crash scan with a
  // stack trace, and a string chaseAfterMs made thresholds NaN so
  // the task silently never reminded — both must exit 2 untouched.
  const isDate = v => typeof v === 'string' && !Number.isNaN(Date.parse(v));
  const seenIds = new Set();
  for (const t of data.tasks) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) bad('has a non-object task');
    if (!TASK_STATUSES.includes(t.status)) {
      bad(`task ${t.id || '(no id)'} has invalid status ` +
        `${JSON.stringify(t.status)} (expected ${TASK_STATUSES.join('|')})`);
    }
    const idOk = typeof t.id === 'string' && /^T\d+$/.test(t.id);
    if (!idOk || seenIds.has(t.id)) bad(`has invalid or duplicate task id ${JSON.stringify(t.id)}`);
    seenIds.add(t.id);
    if (typeof t.who !== 'string' || !t.who || typeof t.what !== 'string' || !t.what) {
      bad(`task ${t.id} is missing who/what`);
    }
    if (!isDate(t.createdAt) || !isDate(t.cycleStartedAt)) {
      bad(`task ${t.id} has unparseable createdAt/cycleStartedAt`);
    }
    if (t.dueAt !== null && !isDate(t.dueAt)) bad(`task ${t.id} has unparseable dueAt`);
    if (!Number.isInteger(t.cycle) || t.cycle < 1) bad(`task ${t.id} has invalid cycle`);
    if (t.rearms !== undefined && (!Number.isInteger(t.rearms) || t.rearms < 0)) {
      bad(`task ${t.id} has invalid rearms`);
    }
    for (const k of ['chaseAfterMs', 'reassignAfterMs']) {
      if (typeof t[k] !== 'number' || !Number.isFinite(t[k]) || t[k] < 0) {
        bad(`task ${t.id} has invalid ${k}`);
      }
    }
    if (t.chaseAfterMs > t.reassignAfterMs) bad(`task ${t.id} chaseAfterMs exceeds reassignAfterMs`);
    if (!t.notified || typeof t.notified !== 'object' ||
        ['chase', 'reassign', 'overdue'].some(k => typeof t.notified[k] !== 'boolean')) {
      bad(`task ${t.id} has invalid notified flags`);
    }
    if (!Array.isArray(t.chases) || !Array.isArray(t.history)) {
      bad(`task ${t.id} is missing chases/history arrays`);
    }
    for (const k of ['evidence', 'note', 'closedAt']) {
      if (t[k] !== null && t[k] !== undefined && typeof t[k] !== 'string') {
        bad(`task ${t.id} has invalid ${k}`);
      }
    }
  }
  return data;
}

function saveLedger(file, data) {
  // Atomic write: tmp in same dir + rename, so a killed process cannot
  // leave a half-written ledger behind.
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir,
    `.task-ledger.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Read-modify-write under an exclusive lock file: two scans, or a scan
// racing a `done`, must not lose each other's update (a lost `done`
// would re-notify a delivered task; a lost scan mark would duplicate
// a notification). Stale locks (>30s, holder died) are broken.
function withLock(file, fn) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const lock = file + '.lock';
  const token = `${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > 30000;
      } catch (_) { stale = true; /* lock vanished; retry */ }
      if (stale) {
        try { fs.unlinkSync(lock); } catch (_) { /* raced; retry */ }
        continue;
      }
      if (Date.now() > deadline) fail(`ledger ${file} is locked by another process`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      if (fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock);
    } catch (_) { /* already gone */ }
  }
}

// ------------------------------------------------------------- time
// Durations: 90s / 15m / 2h / 1d (also bare minutes). Absolute: ISO 8601.
function parseDuration(text, flag) {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(String(text).trim());
  if (!m) fail(`${flag}: cannot parse duration ${JSON.stringify(text)} (use 15m, 2h, 1d)`);
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2] || 'm'];
  return Math.round(parseFloat(m[1]) * mult);
}

function parseWhen(text, baseMs, flag) {
  if (/^\d+(?:\.\d+)?(s|m|h|d)?$/.test(String(text).trim())) {
    return baseMs + parseDuration(text, flag);
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) {
    fail(`${flag}: cannot parse ${JSON.stringify(text)} (use a duration like 2h or an ISO time)`);
  }
  return ms;
}

function parseNow(opts) {
  if (!opts.now) return Date.now();
  const ms = Date.parse(opts.now);
  if (Number.isNaN(ms)) fail(`--now: cannot parse ${JSON.stringify(opts.now)}`);
  return ms;
}

const iso = ms => new Date(ms).toISOString();
const ageMin = (now, fromMs) => Math.max(0, Math.floor((now - fromMs) / 60000));

// ------------------------------------------------------------- stages
// Thresholds for one dispatch cycle. Each stage notifies at most once
// per cycle (notified flags); reassign starts a fresh cycle.
function dueStages(task, now) {
  if (task.status !== 'open') return [];
  const start = Date.parse(task.cycleStartedAt);
  const stages = [];
  if (!task.notified.chase && now >= start + task.chaseAfterMs) {
    stages.push({ stage: 'chase', at: start + task.chaseAfterMs,
      action: `chase ${task.who} (no delivery ${ageMin(now, start)}m after dispatch)` });
  }
  if (!task.notified.reassign && now >= start + task.reassignAfterMs) {
    stages.push({ stage: 'reassignable', at: start + task.reassignAfterMs,
      action: `${task.who} silent ${ageMin(now, start)}m: reassign or chase again` });
  }
  if (task.dueAt && !task.notified.overdue && now >= Date.parse(task.dueAt)) {
    stages.push({ stage: 'overdue', at: Date.parse(task.dueAt),
      action: `deadline passed (${task.dueAt}); chase ${task.who} or reassign` });
  }
  return stages.sort((a, b) => a.at - b.at);
}

function stageOf(task, now) {
  if (task.status !== 'open') return task.status;
  const start = Date.parse(task.cycleStartedAt);
  if (task.dueAt && now >= Date.parse(task.dueAt)) return 'overdue';
  if (now >= start + task.reassignAfterMs) return 'reassignable';
  if (now >= start + task.chaseAfterMs) return 'chase-due';
  return 'open';
}

// ------------------------------------------------------------- commands
function cmdAdd(opts) {
  const who = (opts.who || '').trim();
  const what = (opts.what || '').trim();
  if (!who) fail('add requires --who <assignee>');
  if (!what) fail('add requires --what <task>');
  const at = opts.at ? parseWhen(opts.at, Date.now(), '--at') : Date.now();
  const chaseAfterMs = opts['chase-after'] !== undefined
    ? parseDuration(opts['chase-after'], '--chase-after') : DEFAULT_CHASE_MS;
  const reassignAfterMs = opts['reassign-after'] !== undefined
    ? parseDuration(opts['reassign-after'], '--reassign-after') : DEFAULT_REASSIGN_MS;
  if (chaseAfterMs > reassignAfterMs) {
    fail('--chase-after must not exceed --reassign-after');
  }
  const dueAt = opts.due !== undefined ? iso(parseWhen(opts.due, at, '--due')) : null;
  const file = ledgerPath(opts);
  return withLock(file, () => {
    const data = loadLedger(file, { create: true });
    const task = {
      id: `T${data.nextId++}`,
      who, what,
      status: 'open',
      createdAt: iso(at),
      cycle: 1,
      cycleStartedAt: iso(at),
      dueAt,
      chaseAfterMs, reassignAfterMs,
      notified: { chase: false, reassign: false, overdue: false },
      chases: [],
      history: [{ at: iso(at), event: 'dispatched', who }],
      evidence: null, note: opts.note || null, closedAt: null,
    };
    data.tasks.push(task);
    saveLedger(file, data);
    console.log(`${task.id} dispatched to ${who}: ${what}` +
      (dueAt ? ` (due ${dueAt})` : '') +
      `; chase at +${Math.round(chaseAfterMs / 60000)}m, ` +
      `reassignable at +${Math.round(reassignAfterMs / 60000)}m`);
    return task;
  });
}

function findTask(data, id) {
  const task = data.tasks.find(t => t.id === id);
  if (!task) fail(`no such task: ${id}`);
  return task;
}

function mutate(opts, id, fn) {
  const file = ledgerPath(opts);
  return withLock(file, () => {
    const data = loadLedger(file);
    const task = findTask(data, id);
    const out = fn(task, data);
    saveLedger(file, data);
    // Print only after the save lands: a success line for a write that
    // failed would close the loop on paper only.
    if (typeof out === 'string') console.log(out);
    return out;
  });
}

function requireOpen(task, verb) {
  if (task.status !== 'open') {
    fail(`${task.id} is already ${task.status}; cannot ${verb}`);
  }
}

function cmdScan(opts) {
  const file = ledgerPath(opts);
  const now = parseNow(opts);
  if (!fs.existsSync(file)) {
    // Nothing registered yet: legitimate empty state, stay silent so
    // the hook does not wake anyone before the first dispatch.
    if (opts.json) console.log(JSON.stringify({ scanned: 0, notified: [] }));
    else console.log('task-ledger scan: no ledger yet, nothing registered');
    return;
  }
  const queue = queuePath(opts, file);
  const entries = withLock(file, () => {
    const data = loadLedger(file);
    const fresh = [];
    for (const task of data.tasks) {
      for (const s of dueStages(task, now)) {
        fresh.push({
          // Deterministic id: if we crash after appending but before
          // saving the notified flags, the next scan re-appends the
          // same id and the consumer dedups on it (at-least-once).
          id: `${task.id}:c${task.cycle}:${s.stage}` +
            (task.rearms ? `:r${task.rearms}` : ''),
          at: iso(now),
          type: `task_${s.stage}`,
          taskId: task.id, who: task.who, what: task.what,
          dueAt: task.dueAt, cycleStartedAt: task.cycleStartedAt,
          ageMinutes: ageMin(now, Date.parse(task.cycleStartedAt)),
          action: s.action,
        });
        task.notified[s.stage === 'reassignable' ? 'reassign' : s.stage] = true;
      }
    }
    if (fresh.length) {
      // Queue first, flags second: a crash between them re-notifies
      // (dedup by id) instead of silently losing the reminder.
      fs.mkdirSync(path.dirname(queue), { recursive: true });
      fs.appendFileSync(queue,
        fresh.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
      saveLedger(file, data);
    }
    return fresh;
  });
  if (opts.json) {
    console.log(JSON.stringify({ notified: entries }, null, 2));
  } else if (entries.length) {
    for (const e of entries) console.log(`notify ${e.id}: ${e.action} — ${e.what}`);
  } else {
    console.log('task-ledger scan: nothing newly due');
  }
}

function describe(task, now) {
  const stage = stageOf(task, now);
  const age = ageMin(now, Date.parse(task.cycleStartedAt));
  return `${task.id} [${stage}] ${task.who}: ${task.what}` +
    ` (dispatched ${task.createdAt}, cycle ${age}m ago` +
    (task.dueAt ? `, due ${task.dueAt}` : '') +
    (task.chases.length ? `, chased ${task.chases.length}x` : '') + ')';
}

function cmdList(opts, { all = false } = {}) {
  const file = ledgerPath(opts);
  const now = parseNow(opts);
  const data = loadLedger(file, { missingOk: true });
  const tasks = data ? data.tasks.filter(t => all || opts.all || t.status === 'open') : [];
  if (opts.json) {
    console.log(JSON.stringify(tasks.map(t => ({ ...t, stage: stageOf(t, now) })), null, 2));
    return;
  }
  if (!tasks.length) {
    console.log(all || opts.all ? 'no tasks registered' : 'no open tasks');
    return;
  }
  for (const t of tasks) console.log(describe(t, now));
}

function cmdCheck(opts) {
  const file = ledgerPath(opts);
  const now = parseNow(opts);
  const data = loadLedger(file); // missing/corrupt: exit 2, never clean
  if (!data.tasks.length) fail(`ledger ${file} is empty; nothing was checked`);
  const bad = data.tasks.filter(t =>
    ['reassignable', 'overdue'].includes(stageOf(t, now)));
  for (const t of bad) console.log(describe(t, now));
  if (bad.length) {
    console.log(`task-ledger check: ${bad.length} open task(s) reassignable/overdue`);
    process.exit(1);
  }
  const open = data.tasks.filter(t => t.status === 'open').length;
  console.log(`task-ledger check: clean (${open} open, none reassignable/overdue)`);
}

function cmdStatus(opts) {
  const file = ledgerPath(opts);
  const now = parseNow(opts);
  const data = loadLedger(file, { missingOk: true });
  if (!data) { console.log(`no ledger at ${file}; nothing registered`); return; }
  const counts = {};
  for (const t of data.tasks) {
    const s = stageOf(t, now);
    counts[s] = (counts[s] || 0) + 1;
  }
  console.log(`${file}: ` +
    (Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'empty'));
}

// ------------------------------------------------------------- parsing
const TASK_VALUE_FLAGS = new Set(['--file', '--notify', '--who', '--what', '--due',
  '--chase-after', '--reassign-after', '--at', '--now', '--evidence', '--note']);
const BOOL_FLAGS = new Set(['--json', '--all', '--open', '--help', '-h']);

function parseArgs(args) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (TASK_VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${a} requires a value`);
      opts[a.slice(2)] = v;
      i++;
    } else if (BOOL_FLAGS.has(a)) {
      opts[a.replace(/^-+/, '')] = true;
    } else if (a.startsWith('-')) {
      fail(`unknown argument: ${a}`);
    } else {
      positional.push(a);
    }
  }
  return { opts, positional };
}

const USAGE = `Usage:
  task-ledger add --who <assignee> --what <task> [--due 2h|<iso>]
                  [--chase-after 15m] [--reassign-after 30m] [--at <iso>]
  task-ledger list [--all] [--json]
  task-ledger scan [--now <iso>] [--notify <queue.jsonl>] [--json]
  task-ledger chase <id> [--note <text>]   # re-arms chase/reassign timers
  task-ledger reassign <id> --who <assignee> [--due 1h|<iso>]  # --due required if overdue
  task-ledger extend <id> --due 3h|<iso>
  task-ledger done <id> --evidence <url|text>
  task-ledger cancel <id> --note <reason>
  task-ledger check | status
Ledger: --file, else $TASK_LEDGER, else ~/.local/state/task-ledger/tasks.json
Exit: 1 = check found reassignable/overdue; 2 = usage/ledger error.`;

function mainInner(argv) {
  const args = argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === '--help' || cmd === '-h') { console.log(USAGE); return; }
  if (cmd === '--self-test') return selfTest();
  const { opts, positional } = parseArgs(args.slice(1));
  if (opts.help || opts.h) { console.log(USAGE); return; }
  const id = positional[0];
  const needId = () => { if (!id) fail(`${cmd} requires a task id`); return id; };
  if (positional.length > 1) fail(`unexpected extra argument: ${positional[1]}`);

  switch (cmd) {
    case 'add':
      if (positional.length) fail('add takes --who/--what, not positional arguments');
      cmdAdd(opts);
      break;
    case 'list': cmdList(opts); break;
    case 'scan': cmdScan(opts); break;
    case 'check': cmdCheck(opts); break;
    case 'status': cmdStatus(opts); break;
    case 'chase':
      mutate(opts, needId(), task => {
        requireOpen(task, 'chase');
        const now = parseNow(opts);
        task.chases.push({ at: iso(now), note: opts.note || null });
        // Re-arm: without this a task with no deadline notified chase
        // + reassignable once and then went silent forever. A chase
        // restarts the chase/reassign timers from now (and lets an
        // already-passed deadline fire once more), so an unanswered
        // chase escalates again instead of disappearing.
        task.cycleStartedAt = iso(now);
        task.notified = { chase: false, reassign: false, overdue: false };
        task.rearms = (task.rearms || 0) + 1;
        task.history.push({ at: iso(now), event: 'chased', rearms: task.rearms });
        return `${task.id} chased (${task.chases.length}x, timers re-armed): ` +
          `${task.who} — ${task.what}`;
      });
      break;
    case 'reassign': {
      const who = (opts.who || '').trim();
      if (!who) fail('reassign requires --who <new assignee>');
      mutate(opts, needId(), task => {
        requireOpen(task, 'reassign');
        const now = parseNow(opts);
        // Keeping an already-passed deadline would make the fresh
        // cycle instantly overdue; a new owner needs a new promise.
        if (task.dueAt && now >= Date.parse(task.dueAt) && opts.due === undefined) {
          fail(`${task.id} is overdue (due ${task.dueAt}); reassign requires --due <duration|iso>`);
        }
        if (opts.due !== undefined && parseWhen(opts.due, now, '--due') <= now) {
          fail('--due must be in the future when reassigning');
        }
        task.history.push({ at: iso(now), event: 'reassigned', from: task.who, to: who });
        task.who = who;
        task.cycle += 1;
        task.cycleStartedAt = iso(now);
        task.notified = { chase: false, reassign: false, overdue: false };
        task.chases = [];
        if (opts.due !== undefined) task.dueAt = iso(parseWhen(opts.due, now, '--due'));
        return `${task.id} reassigned to ${who} (cycle ${task.cycle}); timers reset`;
      });
      break;
    }
    case 'extend':
      if (opts.due === undefined) fail('extend requires --due <duration|iso>');
      mutate(opts, needId(), task => {
        requireOpen(task, 'extend');
        task.dueAt = iso(parseWhen(opts.due, Date.now(), '--due'));
        // A new deadline is a new promise: let overdue fire again.
        task.notified.overdue = false;
        task.history.push({ at: iso(Date.now()), event: 'extended', dueAt: task.dueAt });
        return `${task.id} extended; due ${task.dueAt}`;
      });
      break;
    case 'done': {
      const evidence = (opts.evidence || '').trim();
      if (!evidence) fail('done requires --evidence <url|text> (delivery proof closes the loop)');
      mutate(opts, needId(), task => {
        requireOpen(task, 'close');
        task.status = 'done';
        task.evidence = evidence;
        task.closedAt = iso(Date.now());
        task.history.push({ at: task.closedAt, event: 'done', evidence });
        return `${task.id} done: ${task.what} (${evidence})`;
      });
      break;
    }
    case 'cancel': {
      const note = (opts.note || '').trim();
      if (!note) fail('cancel requires --note <reason>');
      mutate(opts, needId(), task => {
        requireOpen(task, 'cancel');
        task.status = 'cancelled';
        task.note = note;
        task.closedAt = iso(Date.now());
        task.history.push({ at: task.closedAt, event: 'cancelled', note });
        return `${task.id} cancelled: ${note}`;
      });
      break;
    }
    default:
      fail(`unknown command: ${cmd}\n${USAGE}`);
  }
}

// ------------------------------------------------------------- self-test
function selfTest() {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-ledger-test-'));
  const ledger = path.join(dir, 'tasks.json');
  const queue = path.join(dir, 'notifications.jsonl');
  let failCount = 0;
  const check = (cond, label) => {
    console.log(`${cond ? 'ok' : 'FAIL'} - ${label}`);
    if (!cond) failCount++;
  };
  const run = args => {
    const r = spawnSync(process.execPath, [__filename, ...args],
      { encoding: 'utf8' });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
  };
  const queueEntries = () => fs.existsSync(queue)
    ? fs.readFileSync(queue, 'utf8').trim().split('\n').filter(Boolean)
        .map(l => JSON.parse(l))
    : [];
  const T0 = '2026-12-29T00:00:00.000Z';
  const at = min => iso(Date.parse(T0) + min * 60000);
  try {
    // Missing ledger: scan silent, check exit 2 (never fake-clean).
    let r = run(['scan', '--file', ledger, '--notify', queue]);
    check(r.code === 0 && queueEntries().length === 0,
      'scan with no ledger is silent, no notifications');
    r = run(['check', '--file', ledger]);
    check(r.code === 2, 'check with no ledger exits 2');

    r = run(['add', '--who', 'Alice', '--what', 'vendor list',
      '--due', '2h', '--at', T0, '--file', ledger]);
    check(r.code === 0 && /T1 dispatched to Alice/.test(r.out), 'add registers dispatch');
    r = run(['add', '--what', 'no assignee', '--file', ledger]);
    check(r.code === 2, 'add without --who exits 2');
    r = run(['add', '--who', 'X', '--what', 'y', '--due', 'soon', '--file', ledger]);
    check(r.code === 2, 'add with unparseable --due exits 2');
    r = run(['add', '--who', 'X', '--what', 'y', '--chase-after', '40m',
      '--reassign-after', '30m', '--file', ledger]);
    check(r.code === 2, 'chase-after beyond reassign-after exits 2');

    r = run(['scan', '--now', at(14), '--file', ledger, '--notify', queue]);
    check(r.code === 0 && queueEntries().length === 0, 'scan at +14m: nothing due');
    r = run(['scan', '--now', at(16), '--file', ledger, '--notify', queue]);
    let entries = queueEntries();
    check(entries.length === 1 && entries[0].type === 'task_chase' &&
      entries[0].id === 'T1:c1:chase' && entries[0].who === 'Alice',
      'scan at +16m queues one chase notification');
    r = run(['scan', '--now', at(17), '--file', ledger, '--notify', queue]);
    check(queueEntries().length === 1, 'rescan is idempotent (stage notified once)');
    r = run(['check', '--now', at(17), '--file', ledger]);
    check(r.code === 0, 'check clean before reassign threshold');
    r = run(['scan', '--now', at(31), '--file', ledger, '--notify', queue]);
    entries = queueEntries();
    check(entries.length === 2 && entries[1].type === 'task_reassignable',
      'scan at +31m queues reassignable notification');
    r = run(['check', '--now', at(31), '--file', ledger]);
    check(r.code === 1 && /reassignable/.test(r.out), 'check exits 1 when reassignable');
    r = run(['list', '--now', at(31), '--file', ledger]);
    check(/\[reassignable\] Alice/.test(r.out), 'list shows reassignable stage');

    r = run(['chase', 'T1', '--note', 'pinged', '--file', ledger]);
    check(r.code === 0 && /chased \(1x, timers re-armed\)/.test(r.out), 'chase is recorded');
    r = run(['scan', '--now', at(121), '--file', ledger, '--notify', queue]);
    entries = queueEntries();
    check(entries.length === 3 && entries[2].type === 'task_overdue',
      'scan past deadline queues overdue notification');

    // Extend: new deadline re-arms overdue.
    r = run(['extend', 'T1', '--due', at(180), '--file', ledger]);
    check(r.code === 0, 'extend sets new deadline');
    run(['scan', '--now', at(150), '--file', ledger, '--notify', queue]);
    check(queueEntries().length === 3, 'no overdue before new deadline');
    run(['scan', '--now', at(181), '--file', ledger, '--notify', queue]);
    check(queueEntries().length === 4 &&
      queueEntries()[3].type === 'task_overdue',
      'overdue fires again after extension');

    // Done requires evidence; closed tasks never notify again.
    r = run(['done', 'T1', '--file', ledger]);
    check(r.code === 2, 'done without evidence exits 2');
    r = run(['done', 'T1', '--evidence', 'ctx_abc123', '--file', ledger]);
    check(r.code === 0 && /T1 done/.test(r.out), 'done with evidence closes task');
    run(['scan', '--now', at(9999), '--file', ledger, '--notify', queue]);
    check(queueEntries().length === 4, 'closed task never notifies again');
    r = run(['done', 'T1', '--evidence', 'again', '--file', ledger]);
    check(r.code === 2, 'closing twice exits 2');
    check(!fs.existsSync(ledger + '.lock'),
      'failed command inside the lock still releases it');

    // Reassign resets the cycle and timers.
    run(['add', '--who', 'Carol', '--what', 'regional list', '--at', T0,
      '--file', ledger]);
    run(['scan', '--now', at(31), '--file', ledger, '--notify', queue]);
    check(queueEntries().some(e => e.id === 'T2:c1:reassignable'),
      'second task reaches reassignable');
    // Chase re-arms a no-deadline task: timers restart, stages fire
    // again under a new notification id instead of going silent.
    r = run(['chase', 'T2', '--now', at(31), '--file', ledger]);
    check(r.code === 0 && /timers re-armed/.test(r.out), 'chase re-arms timers');
    run(['scan', '--now', at(45), '--file', ledger, '--notify', queue]);
    check(!queueEntries().some(e => e.id === 'T2:c1:chase:r1'),
      're-armed chase does not fire early');
    run(['scan', '--now', at(47), '--file', ledger, '--notify', queue]);
    check(queueEntries().some(e => e.id === 'T2:c1:chase:r1'),
      're-armed chase fires again after chase-after');
    run(['scan', '--now', at(62), '--file', ledger, '--notify', queue]);
    check(queueEntries().some(e => e.id === 'T2:c1:reassignable:r1'),
      're-armed reassignable fires again after reassign-after');
    r = run(['reassign', 'T2', '--who', 'Dave', '--file', ledger]);
    check(r.code === 0 && /reassigned to Dave \(cycle 2\)/.test(r.out),
      'reassign starts a fresh cycle');
    const before = queueEntries().length;
    run(['scan', '--file', ledger, '--notify', queue]);
    check(queueEntries().length === before,
      'fresh cycle does not notify immediately');
    r = run(['cancel', 'T2', '--file', ledger]);
    check(r.code === 2, 'cancel without reason exits 2');
    r = run(['cancel', 'T2', '--note', 'superseded', '--file', ledger]);
    check(r.code === 0, 'cancel with reason closes task');

    // Reassigning an overdue task must carry a fresh deadline.
    run(['add', '--who', 'Erin', '--what', 'partner list', '--due', '1h',
      '--at', T0, '--file', ledger]);
    run(['scan', '--now', at(61), '--file', ledger, '--notify', queue]);
    check(queueEntries().some(e => e.id === 'T3:c1:overdue'),
      'third task goes overdue');
    r = run(['reassign', 'T3', '--who', 'Dave', '--now', at(61),
      '--file', ledger]);
    check(r.code === 2 && /reassign requires --due/.test(r.out),
      'reassign overdue without --due exits 2');
    r = run(['reassign', 'T3', '--who', 'Dave', '--due', at(30),
      '--now', at(61), '--file', ledger]);
    check(r.code === 2 && /in the future/.test(r.out),
      'reassign with a past --due exits 2');
    r = run(['reassign', 'T3', '--who', 'Dave', '--due', '1h',
      '--now', at(61), '--file', ledger]);
    check(r.code === 0 && /reassigned to Dave \(cycle 2\)/.test(r.out),
      'reassign overdue with fresh --due works');
    const beforeT3 = queueEntries().length;
    run(['scan', '--now', at(62), '--file', ledger, '--notify', queue]);
    check(queueEntries().length === beforeT3,
      'fresh cycle is not instantly overdue');
    run(['scan', '--now', at(122), '--file', ledger, '--notify', queue]);
    check(queueEntries().some(e => e.id === 'T3:c2:overdue'),
      'overdue fires at the new deadline');

    // Corrupt / illegal ledger: exit 2, file untouched.
    const corrupt = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corrupt, '{not json');
    r = run(['scan', '--file', corrupt, '--notify', queue]);
    check(r.code === 2 && fs.readFileSync(corrupt, 'utf8') === '{not json',
      'corrupt ledger refused, never overwritten');
    const badStatus = path.join(dir, 'bad.json');
    fs.writeFileSync(badStatus, JSON.stringify({ version: 1, nextId: 2, tasks: [
      { id: 'T1', who: 'X', what: 'y', status: 'Pending',
        cycleStartedAt: T0 }] }));
    r = run(['check', '--file', badStatus]);
    check(r.code === 2 && /invalid status/.test(r.out),
      'illegal status exits 2, never clean');
    // Field-corrupt ledgers (valid JSON, broken fields) exit 2 too:
    // missing notified used to crash scan, a string threshold made
    // the task silently never remind.
    const validTask = { id: 'T1', who: 'X', what: 'y', status: 'open',
      createdAt: T0, cycle: 1, cycleStartedAt: T0, dueAt: null,
      chaseAfterMs: 900000, reassignAfterMs: 1800000,
      notified: { chase: false, reassign: false, overdue: false },
      chases: [], history: [], evidence: null, note: null, closedAt: null };
    const variants = [
      ['missing notified', t => delete t.notified],
      ['string chaseAfterMs', t => { t.chaseAfterMs = '15m'; }],
      ['garbage dueAt', t => { t.dueAt = 'soon'; }],
      ['garbage cycleStartedAt', t => { t.cycleStartedAt = 'whenever'; }],
      ['chase after reassign', t => { t.chaseAfterMs = 3600000; }],
      ['missing chases', t => delete t.chases],
      ['bad cycle', t => { t.cycle = 0; }],
    ];
    for (const [label, mutateTask] of variants) {
      const task = JSON.parse(JSON.stringify(validTask));
      mutateTask(task);
      const f = path.join(dir, 'field.json');
      const body = JSON.stringify({ version: 1, nextId: 2, tasks: [task] });
      fs.writeFileSync(f, body);
      r = run(['scan', '--file', f, '--notify', queue]);
      check(r.code === 2 && fs.readFileSync(f, 'utf8') === body,
        `field-corrupt ledger (${label}) exits 2 untouched`);
    }
    const dupFile = path.join(dir, 'dup.json');
    fs.writeFileSync(dupFile, JSON.stringify({ version: 1, nextId: 3,
      tasks: [validTask, validTask] }));
    r = run(['check', '--file', dupFile]);
    check(r.code === 2 && /duplicate/.test(r.out),
      'duplicate task ids exit 2');
    // Hook and CLI must resolve the same default ledger path.
    const hookPath = path.join(__dirname, 'hooks', 'task-ledger-watch.sh');
    if (fs.existsSync(hookPath)) {
      const hook = fs.readFileSync(hookPath, 'utf8');
      check(hook.includes('${XDG_STATE_HOME:-$HOME/.local/state}/task-ledger/tasks.json'),
        'hook default ledger path matches CLI (XDG_STATE_HOME)');
    }
    r = run(['list', '--bogus', '--file', ledger]);
    check(r.code === 2, 'unknown flag exits 2');
    r = run(['done', 'T99', '--evidence', 'x', '--file', ledger]);
    check(r.code === 2, 'unknown task id exits 2');

    // Stale lock is broken; a live lock blocks with exit 2.
    fs.writeFileSync(ledger + '.lock', 'dead:beef');
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(ledger + '.lock', past, past);
    r = run(['add', '--who', 'Frank', '--what', 'inventory list', '--file', ledger]);
    check(r.code === 0 && /T4 dispatched/.test(r.out), 'stale lock is broken');
    check(!fs.existsSync(ledger + '.lock'), 'lock released after command');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(failCount ? `\nself-test: ${failCount} failures` : '\nself-test: all pass');
  process.exit(failCount ? 1 : 0);
}

function main(argv) {
  try {
    return mainInner(argv);
  } catch (e) {
    if (e && e.usage) {
      console.error(`task-ledger: ${e.message}`);
      process.exit(2);
    }
    throw e;
  }
}

if (require.main === module) main(process.argv);
module.exports = { main, dueStages, stageOf };
