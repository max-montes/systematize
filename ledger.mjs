import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_RULES = {
  procedure: { threshold: 3, windowDays: 14 },
  correction: { threshold: 2, windowDays: 60 },
  friction: { threshold: 3, windowDays: 30 },
};
const TYPES = Object.keys(DEFAULT_RULES);
const STATUSES = ['watching', 'proposed', 'built', 'declined'];
const BATCH_CHARS = 16000;
const MESSAGE_CHARS = 220;
const SESSION_MESSAGE_CHARS = 600;
const MIN_MESSAGE_CHARS = 10;
const MINER_MARKER = '[systematize:mine]';
const SCHEDULED_PROMPT = '[Scheduled prompt #';
const SCHEDULED_OPENING = { sessions: 3, chars: 200 };
const FRICTION_EVENTS = new Set(['tool.execution_start', 'tool.execution_complete', 'session.error', 'session.task_complete', 'abort']);
const EVENT_TYPE = /^\{"type":"([^"]+)"/;
const UNATTENDED = /no interactive user response/i;
const FRICTION_GROUPS = 12;
const LISTED_DAYS = 30;
const LISTED_ENDINGS = 10;
const ENDING_CHARS = 600;
const NEARBY_MESSAGES = { before: 2, after: 6 };
const USAGE =
  'usage: ledger.mjs collect | friction | apply [observations.json] | set <id> <status> | show | session <id> [YYYY-MM-DD] [turn | HH:MM] | rule [<type> <session-days> <window-days>]';

const skillDir = path.dirname(fileURLToPath(import.meta.url));
const ledgerPath = process.env.SYSTEMATIZE_LEDGER ?? path.join(skillDir, 'ledger.json');
const copilotDir = path.join(os.homedir(), '.copilot');
const storePath = path.join(copilotDir, 'session-store.db');
const eventsDir = path.join(copilotDir, 'session-state');

const pad = (number) => String(number).padStart(2, '0');
const daysAgo = (days) => new Date(Date.now() - days * 864e5);
const shortId = (sessionId) => sessionId.slice(0, 8);
const truncate = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text);
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function localDate(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTime(time) {
  const date = new Date(time);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseTimestamp(text) {
  return new Date(/[TZ]/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
}

function readLedger() {
  if (!fs.existsSync(ledgerPath)) return { cursor: 0, pendingCursor: null, patterns: [] };
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
}

function writeLedger(ledger) {
  fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
}

function rulesFor(ledger) {
  return Object.fromEntries(TYPES.map((type) => [type, { ...DEFAULT_RULES[type], ...ledger.rules?.[type] }]));
}

const ruleOf = (rules, pattern) => rules[pattern.type] ?? rules.procedure;
const longestWindow = (rules) => Math.max(...TYPES.map((type) => rules[type].windowDays));
const describeRule = (rule) => `${rule.threshold}+ session-days in ${rule.windowDays} days`;
const fixDate = (pattern) => pattern.fix?.date ?? pattern.statusDate;
const sinceFix = (pattern) => pattern.occurrences.filter((entry) => entry.date > fixDate(pattern));
const listDays = (entries) => entries.map((entry) => `${entry.date} ${entry.session}`).join(', ');

// node:sqlite still announces itself as experimental on stderr, which reads like a failure.
async function openStore() {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type !== 'ExperimentalWarning') emitWarning.call(process, warning, ...rest);
  };
  try {
    const { DatabaseSync } = await import('node:sqlite');
    return new DatabaseSync(storePath, { readOnly: true });
  } finally {
    process.emitWarning = emitWarning;
  }
}

function clean(message) {
  return message
    .replace(/<([a-z][a-z_-]*)\b[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/([^\s/?#]+)\S*/g, '<$1>')
    .replace(/\s+/g, ' ')
    .trim();
}

function sessionName(row) {
  if (row.repository) return row.repository.split('/').pop();
  if (!row.cwd || /[\\/]\.copilot[\\/]chats[\\/]/.test(row.cwd)) return 'chat';
  return path.basename(row.cwd);
}

function readMessages(db, days, where, parameters) {
  return db
    .prepare(
      `select t.id, t.session_id as session, t.turn_index as turn, t.timestamp, t.user_message as message,
              s.repository, s.cwd, s.summary
       from turns t join sessions s on s.id = t.session_id
       where t.user_message is not null
         and replace(substr(t.timestamp, 1, 19), ' ', 'T') >= ?
         and ${where}
       order by t.id`,
    )
    .all(daysAgo(days).toISOString().slice(0, 19), ...parameters)
    .map((row) => {
      const time = parseTimestamp(row.timestamp);
      return { ...row, text: clean(row.message), date: localDate(time), time: localTime(time) };
    })
    .filter((row) => row.text.length >= MIN_MESSAGE_CHARS);
}

// A long prompt that opens several sessions word for word was sent by a schedule, not typed.
function scheduledSessions(db) {
  const openings = db
    .prepare(
      `select t.session_id as session, t.user_message as message
       from turns t
       join (select session_id, min(turn_index) as opening from turns
             where user_message is not null and trim(user_message) <> '' group by session_id) o
         on o.session_id = t.session_id and o.opening = t.turn_index`,
    )
    .all()
    .filter((row) => row.message.length >= SCHEDULED_OPENING.chars);
  const sessions = new Set();
  for (const rows of Map.groupBy(openings, (row) => row.message).values()) {
    if (rows.length >= SCHEDULED_OPENING.sessions) for (const row of rows) sessions.add(row.session);
  }
  return sessions;
}

function mergeRepeats(messages) {
  const kept = new Map();
  for (const message of messages) {
    const key = `${message.session} ${message.date} ${message.text}`;
    const first = kept.get(key);
    if (first) first.repeats += 1;
    else kept.set(key, { ...message, repeats: 1 });
  }
  return [...kept.values()];
}

function printMessages(messages, limit, withTime = false) {
  const bySession = Map.groupBy(messages, (message) => message.session);
  for (const [session, rows] of bySession) {
    const folder = rows[0].repository && rows[0].cwd ? ` (${rows[0].cwd})` : '';
    const summary = rows[0].summary ? ` · ${truncate(clean(rows[0].summary), 70)}` : '';
    console.log(`\n## ${shortId(session)} · ${sessionName(rows[0])}${folder}${summary}`);
    for (const row of rows) {
      const repeats = row.repeats > 1 ? ` (sent ${row.repeats} times that day)` : '';
      const time = withTime ? ` ${row.time}` : '';
      console.log(`${row.date}${time} #${row.turn} ${truncate(row.text, limit)}${repeats}`);
    }
  }
}

function describe(pattern) {
  const fixed = pattern.status === 'built' ? ` ${fixDate(pattern)}` : '';
  return `${pattern.id} [${pattern.type}, ${pattern.status}${fixed}, ${pattern.occurrences.length}] ${pattern.label}`;
}

function printTracked(ledger) {
  console.log('\ntracked patterns:');
  if (!ledger.patterns.length) console.log('  (none)');
  for (const pattern of ledger.patterns) console.log(`  ${describe(pattern)}`);
}

async function collect() {
  const ledger = readLedger();
  const db = await openStore();
  const newestTurn = db.prepare('select coalesce(max(id), 0) as id from turns').get().id;
  const scheduled = scheduledSessions(db);
  const read = readMessages(
    db,
    longestWindow(rulesFor(ledger)),
    `t.id > ? and t.id <= ?
     and t.session_id not in (select session_id from turns where instr(user_message, ?) > 0)`,
    [ledger.cursor ?? 0, newestTurn, MINER_MARKER],
  );
  const typed = read.filter((message) => !scheduled.has(message.session) && !message.text.startsWith(SCHEDULED_PROMPT));
  const unread = mergeRepeats(typed);

  const batch = [];
  let batchChars = 0;
  for (const message of unread) {
    const chars = Math.min(message.text.length, MESSAGE_CHARS);
    if (batch.length && batchChars + chars > BATCH_CHARS) break;
    batch.push(message);
    batchChars += chars;
  }
  const remaining = unread.length - batch.length;

  ledger.pendingCursor = remaining ? batch.at(-1).id : newestTurn;
  writeLedger(ledger);

  const today = localDate(Date.now());
  const sessions = new Set(batch.map((message) => message.session)).size;
  console.log(`previous run: ${(ledger.lastRun === today ? ledger.previousRun : ledger.lastRun) ?? 'none'}`);
  console.log(`${batch.length} unread messages in ${sessions} sessions`);
  if (read.length > typed.length) console.log(`${read.length - typed.length} messages sent by a schedule are left out`);
  if (remaining) console.log(`${remaining} more remain: after apply, run collect again`);
  printTracked(ledger);
  printMessages(batch, MESSAGE_CHARS);
}

function scrub(text) {
  return String(text)
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, '$1')
    .replace(/[A-Za-z0-9_+=-]{40,}/g, '<token>')
    .replace(/\s+/g, ' ')
    .trim();
}

function generalise(message) {
  const text = scrub(String(message).split('\n')[0])
    .replace(/\(Request[ -]ID:?[^)]*\)/gi, '')
    .replace(/https?:\/\/([^\s/'"]+)\S*/g, '<$1>')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s:'"`,)]+/g, '<path>')
    .replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\d+\.\d{2,}|\d{4,}/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(text, 140);
}

function hintFor(args) {
  if (!args || typeof args !== 'object') return '';
  if (typeof args.path === 'string' && !args.command) {
    const parts = args.path.split(/[\\/]/).filter(Boolean);
    return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : args.path;
  }
  return truncate(scrub(args.command ?? args.url ?? args.query ?? args.pattern ?? ''), 70);
}

async function friction() {
  const ledger = readLedger();
  const windowStart = daysAgo(rulesFor(ledger).friction.windowDays).toISOString();
  const since = ledger.frictionCursor > windowStart ? ledger.frictionCursor : windowStart;
  const through = new Date().toISOString();
  const db = await openStore();
  const scheduled = scheduledSessions(db);
  const minerRuns = new Set(
    db.prepare('select distinct session_id as session from turns where instr(user_message, ?) > 0').all(MINER_MARKER).map((row) => row.session),
  );
  const groups = new Map();
  const endings = new Map();
  let sessions = 0;
  let declined = 0;
  let lines = 0;
  let recognised = 0;

  const note = (key, title, event, entry, { always = false, timed = false, tool, hint } = {}) => {
    if (!groups.has(key)) groups.set(key, { title, always, calls: 0, days: new Map(), tools: new Map(), hints: [] });
    const group = groups.get(key);
    const time = Date.parse(event.timestamp);
    const day = { date: localDate(time), session: shortId(entry), scheduled: scheduled.has(entry), times: [] };
    const dayKey = `${day.date} ${day.session}`;
    if (!group.days.has(dayKey)) group.days.set(dayKey, day);
    group.calls += 1;
    if (timed) group.days.get(dayKey).times.push(localTime(time));
    if (tool) group.tools.set(tool, (group.tools.get(tool) ?? 0) + 1);
    if (hint && group.hints.length < 2 && !group.hints.includes(hint)) group.hints.push(hint);
  };

  for (const entry of fs.existsSync(eventsDir) ? fs.readdirSync(eventsDir) : []) {
    const file = path.join(eventsDir, entry, 'events.jsonl');
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat || stat.mtimeMs <= Date.parse(since)) continue;
    sessions += 1;
    const calls = new Map();
    for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
      lines += 1;
      const type = EVENT_TYPE.exec(line.slice(0, 64))?.[1];
      if (type) recognised += 1;
      if (!FRICTION_EVENTS.has(type)) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const data = event.data ?? {};
      if (type === 'tool.execution_start') {
        calls.set(data.toolCallId, { tool: data.toolName ?? 'unknown tool', hint: hintFor(data.arguments) });
        continue;
      }
      if (!(event.timestamp > since)) continue;
      if (type === 'session.task_complete') {
        if (scheduled.has(entry) && !minerRuns.has(entry)) {
          const date = localDate(Date.parse(event.timestamp));
          endings.set(`${date} ${entry}`, `${date} ${shortId(entry)} · ${truncate(scrub(data.summary ?? ''), ENDING_CHARS)}`);
        }
      } else if (type === 'session.error') {
        note(`error ${generalise(data.message ?? '')}`, `run ended in an error · ${generalise(data.message ?? 'no message')}`, event, entry, { always: true });
      } else if (type === 'abort') {
        const byUser = data.reason === 'user_initiated';
        note(`abort ${data.reason}`, byUser ? 'stopped by the user' : `stopped (${data.reason ?? 'no reason given'})`, event, entry, { timed: true });
      } else if (data.success === false) {
        const call = calls.get(data.toolCallId) ?? { tool: 'unknown tool', hint: '' };
        const error = data.error && typeof data.error === 'object' ? data.error : { message: data.error };
        const message = String(error.message ?? data.result?.content ?? 'failed');
        if (error.code === 'denied' || error.code === 'rejected') {
          if (!UNATTENDED.test(message)) {
            declined += 1;
            continue;
          }
          const hint = call.hint ? `${call.tool}: ${call.hint}` : call.tool;
          note('unattended', 'unattended run was denied an approval', event, entry, { always: true, tool: call.tool, hint });
        } else {
          const title = `${call.tool} · ${generalise(message)}`;
          note(title, title, event, entry, { hint: call.hint });
        }
      }
    }
  }
  if (lines && !recognised) throw new Error('the event logs are not in the expected format, so nothing was read');

  const ranked = [...groups.values()].sort((a, b) => b.days.size - a.days.size || b.calls - a.calls);
  const shown = ranked.filter((group) => group.always || group.days.size >= 2).slice(0, FRICTION_GROUPS);
  const hidden = ranked.length - shown.length;

  ledger.pendingFriction = { through, groups: {} };
  console.log(`failures since ${localDate(Date.parse(since))} in ${plural(sessions, 'session')} with activity`);
  const leftOut = [
    declined && `${plural(declined, 'call')} the user declined`,
    hidden && `${plural(hidden, 'other failure')} seen on one session-day or beyond the first ${FRICTION_GROUPS} groups`,
  ].filter(Boolean);
  if (leftOut.length) console.log(`left out: ${leftOut.join(', ')}`);
  if (!shown.length) console.log('nothing to classify');

  shown.forEach((group, index) => {
    const id = `F${index + 1}`;
    const days = [...group.days.values()].sort((a, b) => a.date.localeCompare(b.date) || a.session.localeCompare(b.session));
    ledger.pendingFriction.groups[id] = days.map(({ date, session }) => ({ date, session }));
    const span = days[0].date === days.at(-1).date ? days[0].date : `${days[0].date} to ${days.at(-1).date}`;
    const more = days.length > LISTED_DAYS ? `, +${days.length - LISTED_DAYS} more` : '';
    const inScheduled = days.filter((day) => day.scheduled).length;
    const scheduledNote = inScheduled ? ` (${inScheduled} in scheduled runs)` : '';
    console.log(`\n${id} · ${group.title}`);
    console.log(`     ${plural(group.calls, 'time')} on ${plural(days.length, 'session-day')}${scheduledNote}, ${span}`);
    if (group.tools.size) {
      const tools = [...group.tools].sort((a, b) => b[1] - a[1]).slice(0, 5);
      console.log(`     tools: ${tools.map(([tool, count]) => `${tool} ${count}`).join(', ')}`);
    }
    if (group.hints.length) console.log(`     e.g. ${group.hints.join(' | ')}`);
    const listed = days.slice(0, LISTED_DAYS).map((day) => `${day.date} ${day.session}${day.times.length ? ` at ${day.times.join(' and ')}` : ''}`);
    console.log(`     ${listed.join(', ')}${more}`);
  });

  const closing = [...endings.keys()].sort().map((key) => endings.get(key));
  if (closing.length) {
    const earlier = closing.length > LISTED_ENDINGS ? ` (latest ${LISTED_ENDINGS} of ${closing.length})` : '';
    console.log(`\nhow each scheduled run summed itself up${earlier}:`);
    for (const line of closing.slice(-LISTED_ENDINGS)) console.log(line);
  }
  writeLedger(ledger);
}

function validate(observation, ledger) {
  const problems = [];
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(observation.pattern ?? '')) problems.push('pattern must be a kebab-case id');
  if (observation.group !== undefined) {
    if (!ledger.pendingFriction?.groups?.[observation.group]) problems.push(`no group '${observation.group}' in the last friction output`);
  } else {
    if (typeof observation.session !== 'string' || !observation.session) problems.push('session is required');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(observation.date ?? '')) problems.push('date must be YYYY-MM-DD');
  }
  if (!ledger.patterns.some((pattern) => pattern.id === observation.pattern)) {
    if (!TYPES.includes(observation.type)) problems.push(`new pattern needs type: ${TYPES.join(' | ')}`);
    if (typeof observation.label !== 'string' || !observation.label.trim()) problems.push('new pattern needs label');
  }
  return problems;
}

function apply(file) {
  const ledger = readLedger();
  if (ledger.pendingCursor == null && !ledger.pendingFriction) {
    throw new Error('nothing collected: run collect or friction before apply');
  }

  const observations = file
    ? (JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).observations ?? [])
    : [];
  const rules = rulesFor(ledger);
  const today = localDate(Date.now());
  const problems = [];
  let added = 0;
  let offered = 0;

  observations.forEach((observation, index) => {
    const found = validate(observation, ledger);
    if (found.length) {
      problems.push(`observation ${index + 1}: ${found.join('; ')}`);
      return;
    }
    let pattern = ledger.patterns.find((candidate) => candidate.id === observation.pattern);
    if (!pattern) {
      pattern = {
        id: observation.pattern,
        type: observation.type,
        label: observation.label.trim(),
        status: 'watching',
        statusDate: today,
        occurrences: [],
      };
      ledger.patterns.push(pattern);
    } else if (typeof observation.label === 'string' && observation.label.trim()) {
      pattern.label = observation.label.trim();
    }
    const entries = observation.group
      ? ledger.pendingFriction.groups[observation.group]
      : [{ date: observation.date, session: shortId(observation.session) }];
    for (const entry of entries) {
      offered += 1;
      if (pattern.occurrences.some((seen) => seen.session === entry.session && seen.date === entry.date)) continue;
      pattern.occurrences.push({ date: entry.date, session: entry.session });
      added += 1;
    }
  });
  if (problems.length) throw new Error(`nothing recorded\n  ${problems.join('\n  ')}`);

  for (const pattern of ledger.patterns) {
    const oldest = localDate(daysAgo(ruleOf(rules, pattern).windowDays));
    pattern.occurrences = pattern.occurrences.filter((entry) => entry.date >= oldest).sort((a, b) => a.date.localeCompare(b.date));
  }
  ledger.patterns = ledger.patterns.filter((pattern) => pattern.status !== 'watching' || pattern.occurrences.length);
  if (ledger.pendingCursor != null) ledger.cursor = ledger.pendingCursor;
  ledger.pendingCursor = null;
  if (ledger.pendingFriction) ledger.frictionCursor = ledger.pendingFriction.through;
  ledger.pendingFriction = null;
  if (ledger.lastRun !== today) {
    ledger.previousRun = ledger.lastRun ?? null;
    ledger.lastRun = today;
  }
  writeLedger(ledger);

  const due = ledger.patterns
    .filter((pattern) => pattern.status === 'watching' && pattern.occurrences.length >= ruleOf(rules, pattern).threshold)
    .sort((a, b) => b.occurrences.length - a.occurrences.length);
  const returned = ledger.patterns.filter((pattern) => pattern.status === 'built' && sinceFix(pattern).length);

  const repeats = offered - added;
  const repeatNote = repeats ? ` (${repeats} repeated a session and day already counted)` : '';
  console.log(`recorded ${added} of ${plural(offered, 'session-day')}${repeatNote}; tracking ${plural(ledger.patterns.length, 'pattern')}`);
  if (!due.length && !returned.length) {
    console.log('nothing due');
    return;
  }
  if (returned.length) console.log('came back after a fix:');
  for (const pattern of returned) {
    const before = pattern.fix ? `, ${pattern.fix.before} before the fix` : '';
    console.log(`  ${describe(pattern)}`);
    console.log(`    fixed ${fixDate(pattern)}${before}; since then: ${listDays(sinceFix(pattern))}`);
  }
  if (due.length) console.log('due (reached its threshold, not yet proposed):');
  for (const pattern of due) {
    console.log(`  ${describe(pattern)}`);
    console.log(`    ${describeRule(ruleOf(rules, pattern))}: ${listDays(pattern.occurrences)}`);
  }
}

function setStatus(id, status) {
  if (!STATUSES.includes(status)) throw new Error(`status must be one of: ${STATUSES.join(' | ')}`);
  const ledger = readLedger();
  const pattern = ledger.patterns.find((candidate) => candidate.id === id);
  if (!pattern) throw new Error(`no pattern with id '${id}'`);
  pattern.status = status;
  pattern.statusDate = localDate(Date.now());
  if (status === 'built') pattern.fix = { date: pattern.statusDate, before: pattern.occurrences.length };
  writeLedger(ledger);
  console.log(describe(pattern));
}

function printRules(ledger) {
  const rules = rulesFor(ledger);
  for (const type of TYPES) console.log(`${type}: ${describeRule(rules[type])}`);
}

function show() {
  const ledger = readLedger();
  printRules(ledger);
  printTracked(ledger);
  for (const pattern of ledger.patterns) {
    const fix = pattern.fix ? `; ${pattern.fix.before} before the fix, ${sinceFix(pattern).length} since` : '';
    console.log(`\n${pattern.id} (${pattern.status} since ${pattern.statusDate}${fix})`);
    for (const entry of pattern.occurrences) console.log(`  ${entry.date} ${entry.session}`);
  }
}

function setRule(type, threshold, windowDays) {
  const ledger = readLedger();
  if (type !== undefined) {
    const numbers = [threshold, windowDays].map(Number);
    if (!TYPES.includes(type) || !numbers.every((number) => Number.isInteger(number) && number >= 1)) {
      throw new Error(`usage: ledger.mjs rule <${TYPES.join(' | ')}> <session-days> <window-days>`);
    }
    ledger.rules = { ...ledger.rules, [type]: { threshold: numbers[0], windowDays: numbers[1] } };
    writeLedger(ledger);
  }
  printRules(ledger);
}

async function showSession(id, date, near) {
  if (!id) throw new Error(USAGE);
  const days = longestWindow(rulesFor(readLedger()));
  const db = await openStore();
  let messages = readMessages(db, days, 't.session_id like ?', [`${id}%`]).filter((message) => !date || message.date === date);
  if (!messages.length) throw new Error(`no messages for session '${id}'${date ? ` on ${date}` : ` in the last ${days} days`}`);
  if (near !== undefined) {
    const found = /^\d{1,2}:\d{2}$/.test(near)
      ? messages.findIndex((message) => message.time >= near.padStart(5, '0'))
      : messages.findIndex((message) => message.turn >= Number(near));
    const at = found < 0 ? messages.length - 1 : found;
    messages = messages.slice(Math.max(0, at - NEARBY_MESSAGES.before), at + NEARBY_MESSAGES.after + 1);
  }
  printMessages(messages, SESSION_MESSAGE_CHARS, true);
}

const [command, ...args] = process.argv.slice(2);
const commands = {
  collect,
  friction,
  apply: () => apply(args[0]),
  set: () => setStatus(args[0], args[1]),
  show,
  session: () => showSession(args[0], args[1], args[2]),
  rule: () => setRule(args[0], args[1], args[2]),
};

try {
  if (!commands[command]) throw new Error(USAGE);
  await commands[command]();
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(1);
}
