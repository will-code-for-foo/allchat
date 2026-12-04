'use strict';
// The whole Instagram comment bot, shared by every edition. Written in ES2018 / CommonJS so that it runs on Node 10.17
// as well as on modern Node; the two entry points only plug in what differs between them (the "platform"):
//
//   bot.mjs          Node 20.12+   request = fetch (lib/fetch-transport.mjs), loadEnv = process.loadEnvFile
//   node10/bot.js    Node 10.17+   request = https (lib/transport.js),         loadEnv = lib/env.js
//
//   platform = {
//     root,                        folder holding .env, config*.json, recipe*.txt, logs/ (the repo root)
//     loadEnv(file),               loads KEY=value lines into process.env, throws if the file is missing
//     request({ method, url, headers, body, timeoutMs }) -> Promise<{ status, ok, headers, text }>
//   }
//
// For each comment on one post that has no reply from our account yet, the bot
//   1. sends a private reply (DM) with the recipe   (POST /{ig-id}/messages, recipient.comment_id)
//   2. replies publicly "sent, check DM"            (POST /{comment-id}/replies)
//   3. likes the comment                            (POST /{ig-id}/likes, comment_id)
// It POLLS the official Graph API, so it runs on localhost with no public URL / webhook.
// No progress is kept on disk: a comment with a reply from our account is handled (by this bot on any device, or by
// hand). Only what the current run did is remembered, in memory.
//
//   node bot.mjs --list      show recent posts and their ids          (Node 10: node node10/bot.js --list)
//   node bot.mjs --dry-run   read comments, print what it WOULD do, send nothing
//   node bot.mjs             run for real (Ctrl+C to stop)
//   node bot.mjs --once      one pass and exit
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { dflt, coalesce, clock, plDateTime, stableSort, parseJsonObject } = require('./util');
const { GraphError, NetworkError } = require('./errors');

const readFile = promisify(fs.readFile);
const { existsSync, readFileSync, mkdirSync, appendFileSync, statSync, renameSync } = fs;

function createBot(platform) {
  const ROOT = platform.root;
  try { platform.loadEnv(dflt(process.env.ENV_FILE, path.join(ROOT, '.env'))); } catch (_e) { /* .env is optional if vars are exported */ }

  const args = new Set(process.argv.slice(2));
  const DRY = args.has('--dry-run');
  const ONCE = args.has('--once');

  const env = process.env;
  // Several accounts in one .env: --account=second (or ACCOUNT=second) reads META_TOKEN_SECOND / IG_USER_ID_SECOND
  // and uses config.second.json, so accounts never share settings.
  const accountArg = [...args].find((a) => a.startsWith('--account='));
  const ACCOUNT = (accountArg !== undefined ? accountArg.slice(10) : dflt(env.ACCOUNT, '')).trim();
  const SFX = ACCOUNT ? `_${ACCOUNT.toUpperCase()}` : '';
  const TAG = ACCOUNT ? `.${ACCOUNT.toLowerCase()}` : '';
  // The kind of token you have decides the API host (README explains where each comes from):
  //   IG_TOKEN    "Instagram Login"                       -> graph.instagram.com, no comment likes
  //   META_TOKEN  "Unified Login" / "Facebook Login"      -> graph.facebook.com (PAGE_TOKEN is the old name)
  // With META_TOKEN, IG_USER_ID is optional: it is looked up via /me/assigned_instagram_accounts.
  const IG_LOGIN = Boolean(env[`IG_TOKEN${SFX}`]);
  const BASE = `${dflt(env.GRAPH_BASE, IG_LOGIN ? 'https://graph.instagram.com' : 'https://graph.facebook.com')}/${dflt(env.API_VERSION, 'v27.0')}`;
  const TOKEN = coalesce(env[`IG_TOKEN${SFX}`], env[`META_TOKEN${SFX}`], env[`PAGE_TOKEN${SFX}`]);
  let IG_ID = env[`IG_USER_ID${SFX}`];

  const cfgPath = dflt(env.BOT_CONFIG, path.join(ROOT, `config${TAG}.json`));
  const cfg = Object.assign({
    mediaId: '',
    pollSeconds: 60,
    debug: false,                // same as --debug: log every request, response, usage header and decision
    heartbeatSeconds: 300,       // while idle, say "still here" this often
    networkRetrySeconds: 15,     // first wait after the connection drops; doubles up to 5 min
    fullRefreshSeconds: 600,     // re-read the whole comment list at least this often (between: only a cheap count check)
    pauseAtUsagePercent: 85,     // when Meta says this much of the hourly call budget is used, wait
    usagePauseSeconds: 300,      // ...for this long
    maxCallsPerHour: 400,        // our own cap on API calls per hour; lowered automatically after a real "#4" limit
    callWindowSeconds: 3600,     // the window the cap is counted over (only tests change this)
    delaySeconds: [15, 40],      // random pause between comments, keeps us far from rate limits
    likeComments: true,
    triggerRegex: '',            // empty = every comment qualifies; e.g. "❤|przepis"
    startFromUsername: '',       // handle only comments from this person's (oldest) comment onwards; empty = all unanswered ones
    skipIfLikedAtLeast: 0,       // 1 = skip comments older than this run that have a like (you liked what you answered by hand); 0 = off
    replies: ['@{username} wysłane, sprawdź DM 💌'],
    blockedReply: '',            // public reply when Instagram refuses the DM (see isPrivateReplyRefused); empty = none
    recipeFile: 'recipe.txt',
  }, existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {});

  const DM_WINDOW_MS = 7 * 24 * 3600e3 - 3600e3; // Meta: private reply allowed within 7 days of the comment
  const MAX_TRIES = 3;
  const DM_REFUSED = 'refused'; // prefix of st.dm when Instagram will not take a private reply to this comment
  const RATE_LIMIT_PAUSE_MS = 30 * 60e3;
  const RUN_STARTED = Date.now();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log(clock(new Date()), ...a);
  const die = (msg) => { console.error(`\n✗ ${msg}\n`); process.exit(1); };
  const fill = (t, c) => t.split('{username}').join(dflt(c.username, ''));
  const isDone = (s) => Boolean(s && s.dm && s.reply && s.like);

  // --debug (or DEBUG=1, or "debug": true in config): also log every request and response, the raw usage headers
  // and the reasons behind each decision. Never prints tokens (they travel in a header, and any access_token in a URL is stripped).
  const DEBUG = args.has('--debug') || env.DEBUG === '1' || cfg.debug === true;
  const dlog = (...a) => {
    if (!DEBUG) return;
    const d = new Date();
    console.log(`${clock(d)}.${String(d.getMilliseconds()).padStart(3, '0')} ·`, ...a);
  };

  // Always on: one JSON line per API call in logs/api[.account].jsonl (time, method, path, status, duration, error, raw
  // usage headers; never tokens, message texts or usernames). Lets us analyse the rate limit afterwards, e.g. how many
  // percent each kind of call costs.
  const LOG_DIR = dflt(env.LOG_DIR, path.join(ROOT, 'logs'));
  const API_LOG = path.join(LOG_DIR, `api${TAG}.jsonl`);
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    if (existsSync(API_LOG) && statSync(API_LOG).size > 5e6) renameSync(API_LOG, `${API_LOG}.1`); // simple rotation
  } catch (_e) { /* logging must never stop the bot */ }
  const apiLog = (rec) => { try { appendFileSync(API_LOG, `${JSON.stringify(rec)}\n`); } catch (_e) { /* ignore */ } };

  // Meta reports how much of the hourly call budget is used (percent) in the x-app-usage and
  // x-business-use-case-usage headers. We slow down before 100% instead of being blocked for a long time.
  // The two headers come on different endpoints (e.g. reads vs. sends), so each keeps its own last value and the
  // higher of the two counts. Otherwise a harmless "1%" from a read would hide a "95%" seen on the previous send.
  // What we have learned from the logs: only SENDS (DMs) carry x-app-usage, and its `total_time` is the metric that
  // matters (processing time on Meta's side, ~5 s per DM). Public replies and reads do not carry it. So:
  //   - a value is `null` (shown as "?") when we have no reading yet or forgot it after a pause, never a fake 0%;
  //   - each reading is shown with its age, because the "app" value only refreshes on the next DM;
  //   - the brake (throttle) is applied before a DM only, not before a reply or a read.
  const usageBySource = { app: null, buc: null };
  const usageAt = { app: 0, buc: 0 };          // when each reading arrived
  const usageRaw = { app: null, buc: null };   // the headers exactly as Meta sent them (parsed JSON)
  const usageFrom = { app: '', buc: '' };      // which call carried them, e.g. "POST 1784…/messages"
  let usagePct = 0;
  const percentOf = (u) => Math.max(0, ...(u ? [u.call_count, u.total_cputime, u.total_time] : []).filter((n) => typeof n === 'number'));
  function noteUsage(res, label) {
    try {
      const u = JSON.parse(dflt(res.headers['x-app-usage'], 'null'));
      if (u) { usageBySource.app = percentOf(u); usageAt.app = Date.now(); usageRaw.app = u; usageFrom.app = label; }
    } catch (_e) { /* header is optional */ }
    try {
      const b = JSON.parse(dflt(res.headers['x-business-use-case-usage'], 'null'));
      if (b) {
        usageBySource.buc = Math.max(0, ...Object.values(b).reduce((all, list) => all.concat(list.map(percentOf)), []));
        usageAt.buc = Date.now(); usageRaw.buc = b; usageFrom.buc = label;
      }
    } catch (_e) { /* header is optional */ }
    usagePct = Math.max(dflt(usageBySource.app, 0), dflt(usageBySource.buc, 0));
  }
  const ageLabel = (t) => { const s = (Date.now() - t) / 1000; return s >= 90 ? ` (sprzed ${Math.round(s / 60)} min)` : ''; };
  const showPct = (v, at) => (v == null ? '?' : `${v}%${ageLabel(at)}`);
  // "Meta: app 34% · odczyty 1%" and, in detail, the raw numbers behind the percentage (which metric is the high one?)
  const usageSuffix = () => `[API: ${callsInWindow()}/h · Meta: app ${showPct(usageBySource.app, usageAt.app)}, odczyty ${showPct(usageBySource.buc, usageAt.buc)}]`;
  const usageDetail = () => [
    usageRaw.app && `x-app-usage ${JSON.stringify(usageRaw.app)} (z: ${usageFrom.app})`,
    usageRaw.buc && `x-business-use-case-usage ${JSON.stringify(usageRaw.buc)} (z: ${usageFrom.buc})`,
  ].filter(Boolean).join('; ') || 'brak nagłówków zużycia';
  async function throttle() {
    if (usagePct < cfg.pauseAtUsagePercent) return;
    log(`! zużycie limitu API: ${usagePct}% - zwalniam, czekam ${cfg.usagePauseSeconds} s (przed następnym DM)`);
    log(`  szczegóły: ${usageDetail()}; własny licznik: ${callsInWindow()} zapytań w ostatniej godzinie`);
    await sleep(cfg.usagePauseSeconds * 1000);
    usageBySource.app = usageBySource.buc = null; // unknown until the next DM reports it again
    usagePct = 0;
    usageRaw.app = usageRaw.buc = null;
  }

  // Our own count of API calls in the last hour. Meta's usage headers are not on every response, so this is the
  // dependable guard: stay below maxCallsPerHour and, once a real "#4 Application request limit" happens, remember about
  // how many calls that was (progress.learnedCap) and stay below it until the bot is stopped.
  const callTimes = [];
  const windowMs = () => cfg.callWindowSeconds * 1000;
  function callsInWindow() {
    const cutoff = Date.now() - windowMs();
    while (callTimes.length && callTimes[0] < cutoff) callTimes.shift();
    return callTimes.length;
  }
  const callCap = () => Math.min(...[cfg.maxCallsPerHour, progress.learnedCap].filter((n) => n > 0), Infinity);
  async function waitForBudget() {
    while (callsInWindow() >= callCap()) {
      const waitMs = Math.max(callTimes[0] + windowMs() - Date.now() + 200, 200);
      log(`! własny limit ${callCap()} zapytań do API na godzinę - czekam ${Math.ceil(waitMs / 1000)} s`);
      await sleep(waitMs);
    }
  }

  async function graph(method, endpoint, params = {}, { json = false, throttled = false } = {}) {
    await waitForBudget();
    if (throttled) await throttle(); // only DMs are held back by Meta's usage meter
    callTimes.push(Date.now());
    const url = new URL(endpoint.startsWith('http') ? endpoint : `${BASE}/${endpoint}`);
    const headers = { Authorization: `Bearer ${TOKEN}` };
    let payload = null;
    if (method === 'GET') {
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    } else if (json) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(params);
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      payload = new URLSearchParams(params).toString();
    }
    // what we log about the call: method, path and query keys/values with any access_token removed; for POSTs only the
    // names of the body fields (a DM text is personal data and long)
    const shownPath = url.pathname.replace(/^\/v[\d.]+\//, '');
    const shownQuery = new URLSearchParams(url.searchParams);
    shownQuery.delete('access_token');
    const shownQueryText = shownQuery.toString();
    const label = `${method} ${shownPath}`;
    dlog(`→ ${label}${shownQueryText ? `?${decodeURIComponent(shownQueryText)}` : ''}`
      + `${method !== 'GET' ? ` body: {${Object.keys(params).join(', ')}}` : ''}`);
    const t0 = Date.now();
    const rec = { t: new Date(t0).toISOString(), m: method, p: shownPath };
    let res;
    try {
      res = await platform.request({ method, url, headers, body: payload, timeoutMs: 30000 });
    } catch (e) {
      const ne = new NetworkError(e);
      apiLog(Object.assign({}, rec, { s: 0, ms: Date.now() - t0, net: ne.code }));
      dlog(`← brak odpowiedzi po ${Date.now() - t0} ms: ${ne.code}`);
      throw ne;
    }
    noteUsage(res, label);
    const body = parseJsonObject(res.text);
    const ms = Date.now() - t0;
    const hdr = (name) => { const raw = res.headers[name]; try { return JSON.parse(dflt(raw, 'null')); } catch (_e) { return raw; } };
    apiLog(Object.assign({}, rec, { s: res.status, ms },
      body.error ? { code: body.error.code, sub: body.error.error_subcode, msg: body.error.message, trace: body.error.fbtrace_id } : {},
      { app: dflt(hdr('x-app-usage'), undefined), buc: dflt(hdr('x-business-use-case-usage'), undefined), retry: res.headers['retry-after'] }));
    dlog(`← ${res.status} ${ms} ms${body.error ? ` BŁĄD (#${body.error.code}${body.error.error_subcode ? `/${body.error.error_subcode}` : ''}) ${body.error.message}` : ''}`
      + `${res.headers['x-app-usage'] ? ` | x-app-usage ${res.headers['x-app-usage']}` : ''}`
      + `${res.headers['x-business-use-case-usage'] ? ` | x-business-use-case-usage ${res.headers['x-business-use-case-usage']}` : ''}`
      + `${res.headers['retry-after'] ? ` | retry-after ${res.headers['retry-after']}` : ''}`);
    if (!res.ok || body.error) throw new GraphError(dflt(body.error, {}), res.status);
    return body;
  }

  // ---------- progress of this run (memory only) ----------
  // Finished steps and retry counts per comment, for what Instagram cannot show (yet).
  const progress = { comments: {}, learnedCap: 0 };

  // ---------- what Instagram says is handled ----------
  // Replies come nested in the comment list. One from our account means the comment was answered.
  const repliesOf = (c) => dflt(c.replies && c.replies.data, []);
  const moreReplies = (r) => (r && r.paging && r.paging.next != null ? r.paging.next : null);
  const answeredByUs = (c, ownName) => repliesOf(c).some((r) => r.username === ownName);

  // For a comment that looks unanswered: 'ours' if our reply is on a further page of its replies, 'unknown' if some
  // reply has no author (it could be ours, so better not send), otherwise 'none'.
  async function checkReplies(c, ownName) {
    const replies = repliesOf(c).slice();
    let next = moreReplies(c.replies);
    for (let page = 0; next && page < 20; page++) {
      const res = await graph('GET', next);
      replies.push(...dflt(res.data, []));
      next = moreReplies(res);
    }
    if (replies.some((r) => r.username === ownName)) return 'ours';
    return next || replies.some((r) => !r.username) ? 'unknown' : 'none';
  }

  // ---------- Graph calls ----------
  // Instagram returns comments newest first (documented: "reverse chronological order by default"). With `isSettled`,
  // reading stops after the first page on which nothing is left to do: everything after it is older, so also done.
  // That is 1-2 calls instead of one per 50 comments (10 calls for ~460) on every poll with new activity.
  async function fetchComments(isSettled = null) {
    const out = [];
    let next = `${cfg.mediaId}/comments`;
    let params = { fields: 'id,text,username,timestamp,like_count,replies{username}', limit: 50 };
    let partial = false;
    let pages = 0;
    const tsOf = (c) => (c && c.timestamp != null ? c.timestamp : '-');
    for (let page = 0; next && page < 40; page++) {
      const res = await graph('GET', next, params);
      const data = dflt(res.data, []);
      out.push(...data);
      pages++;
      next = res.paging && res.paging.next != null ? res.paging.next : null;
      params = {};
      dlog(`strona ${pages}: ${data.length} komentarzy (${tsOf(data[0])} … ${tsOf(data[data.length - 1])}), `
        + `paging.next: ${next ? 'tak' : 'NIE - to koniec listy'}`);
      if (isSettled && next && data.length > 0 && data.every(isSettled)) {
        partial = true;
        dlog(`na stronie ${pages} nic już nie czeka (wszystko załatwione albo starsze od startu): przestaję czytać`);
        break;
      }
    }
    return { all: out, partial, pages };
  }

  const sendDm = (c, text) => graph('POST', `${IG_ID}/messages`,
    { recipient: { comment_id: c.id }, message: { text: fill(text, c) } }, { json: true, throttled: true });
  const randomReply = () => cfg.replies[Math.floor(Math.random() * cfg.replies.length)];
  const sendReply = (c, text) => graph('POST', `${c.id}/replies`, { message: fill(text, c) });
  const likeComment = (c) => graph('POST', `${IG_ID}/likes`, { comment_id: c.id }, { json: true });

  // ---------- per-comment logic ----------
  let likesDisabled = !cfg.likeComments || IG_LOGIN;
  let likeFailStreak = 0;

  // Runs one action for one comment. Terminal results are stored as st[name]; a transient error leaves
  // it null so the next poll retries (up to MAX_TRIES). Rate limits / bad token abort the whole cycle.
  async function step(c, st, name, fn) {
    if (DRY) { log(`[dry-run] ${name} -> @${c.username}`); st[name] = 'dry'; return; }
    try {
      await fn();
      st[name] = 'ok';
      log(`✓ ${name} -> @${c.username}  ${usageSuffix()}`);
      if (name === 'like') likeFailStreak = 0;
      if (name === 'reply' && expectedCount !== null) expectedCount += 1; // our reply is itself a new comment
    } catch (e) {
      if (!(e instanceof GraphError)) throw e;
      if (e.isAuth || e.isRateLimit) throw e;
      if (name === 'like') {
        // likes are a nice-to-have: never let them block the DM
        log(`! like nie wyszedł (@${c.username}): ${e.message}`);
        st.like = `failed: ${e.message}`;
        if (e.isPermission || ++likeFailStreak >= 3) {
          likesDisabled = true;
          log('! wyłączam lajkowanie na tę sesję (sprawdź uprawnienie instagram_manage_engagement)');
        }
        return;
      }
      if (e.isPermission) {
        const hint = /disabled access to Instagram Direct Messaging/i.test(e.message)
          ? 'W Instagramie włącz: Ustawienia → Wiadomości i odpowiedzi na relacje → Kontrola wiadomości → Połączone narzędzia → „Zezwalaj na dostęp do wiadomości".'
          : 'Sprawdź uprawnienia i konfigurację aplikacji w panelu Meta (README, krok 3).';
        die(`Nie udało się wykonać "${name}": ${e.message}\n${hint}`);
      }
      if (name === 'dm' && e.isPrivateReplyRefused) {
        st.dm = `${DM_REFUSED}: ${e.message}`; // final at once: no retries, handle() posts blockedReply instead
        log(`! dm -> @${c.username}: Instagram nie przyjmuje prywatnej odpowiedzi na ten komentarz: ${e.message}`);
        return;
      }
      st[`${name}Tries`] = dflt(st[`${name}Tries`], 0) + 1;
      log(`! ${name} -> @${c.username} błąd (${st[`${name}Tries`]}/${MAX_TRIES}): ${e.message}`);
      if (st[`${name}Tries`] >= MAX_TRIES) st[name] = `failed: ${e.message}`;
    }
  }

  // Visual structure of the log: a heavy header per person, a thin line between the steps (DM / reply), a footer.
  const THIN = `${' '.repeat(9)}${'┈'.repeat(46)}`;
  const short = (v) => (!v ? 'brak' : v === 'ok' ? 'ok' : v === 'dry' ? 'próba' : String(v).startsWith('skipped') ? 'pominięto'
    : String(v).startsWith(DM_REFUSED) ? 'odmowa' : 'błąd');

  // returns true if it called the API (so the caller should pause before the next comment)
  async function handle(c, recipe, pos = '') {
    const st = progress.comments[c.id] || (progress.comments[c.id] = { dm: null, reply: null, like: null });
    const before = JSON.stringify(st);
    const age = Date.now() - Date.parse(c.timestamp);
    const t0 = Date.now();
    let acted = false;
    console.log('');
    log(`══════ ${pos ? `[${pos} w tej turze] ` : ''}@${c.username} · komentarz sprzed ${Math.round(age / 60000)} min ${'═'.repeat(14)}`);
    dlog(`@${c.username} (${c.id}), wiek ${Math.round(age / 60000)} min, stan: dm=${st.dm} reply=${st.reply} like=${st.like}`);

    try {
      if (!st.dm) {
        if (age > DM_WINDOW_MS) {
          st.dm = 'skipped: starszy niż 7 dni';
          log(`- pomijam dm -> @${c.username}: komentarz starszy niż 7 dni`);
        } else {
          await step(c, st, 'dm', () => sendDm(c, recipe));
        }
      }
      const sent = st.dm === 'ok' || st.dm === 'dry';
      if (!st.reply && st.dm) {
        let text = '';
        if (sent) text = randomReply();
        else if (st.dm.startsWith(DM_REFUSED)) text = cfg.blockedReply; // tell them how to get the recipe
        if (!text) st.reply = 'skipped';
        else { console.log(THIN); await step(c, st, 'reply', () => sendReply(c, text)); }
      }
      if (!st.like && st.dm) {
        // only after a sent DM: a comment left without our reply is looked at again by the next run
        if (likesDisabled || !sent) st.like = 'skipped';
        else { console.log(THIN); await step(c, st, 'like', () => likeComment(c)); }
      }
    } finally {
      acted = JSON.stringify(st) !== before;
      log(`└─ @${c.username}: dm ${short(st.dm)} · reply ${short(st.reply)} · ${Math.round((Date.now() - t0) / 1000)} s`);
    }
    return acted && [st.dm, st.reply, st.like].some((v) => v === 'ok' || v === 'dry');
  }

  // Reading the whole comment list costs one call per 50 comments (8 calls for ~380), every poll: that alone can eat
  // the app's hourly budget. So each poll first asks one cheap question - "how many comments?" - and only re-reads the
  // list when the number changed, something is still unfinished, or fullRefreshSeconds passed.
  // Instagram counts replies in comments_count, and our own public replies are replies. So every time we post one we
  // raise `expectedCount` by one; otherwise each batch would trigger a pointless full re-read just to find our own
  // replies. Only a count ABOVE what we expect means someone else commented.
  let expectedCount = null;
  let lastFullAt = 0;
  let forceFull = true;
  let lastBeatAt = Date.now();
  let startAt = null; // time of the startFromUsername comment: found by the first read, kept for the whole run

  async function cycle(recipe, ownName, trigger) {
    const mustRefresh = forceFull || Date.now() - lastFullAt > cfg.fullRefreshSeconds * 1000;
    const { comments_count: count } = await graph('GET', cfg.mediaId, { fields: 'comments_count' });
    dlog(`licznik komentarzy: ${count}, oczekiwany: ${expectedCount}, wymuszony pełny odczyt: ${mustRefresh}`
      + ` (niedokończone: ${forceFull}, od ostatniego pełnego odczytu: ${Math.round((Date.now() - lastFullAt) / 1000)} s)`);
    if (!mustRefresh && typeof count === 'number' && expectedCount !== null && count <= expectedCount) { // nothing new
      dlog('licznik się nie zwiększył: nie czytam listy');
      if (Date.now() - lastBeatAt > cfg.heartbeatSeconds * 1000) {
        lastBeatAt = Date.now();
        log(`czuwam: ${count} komentarzy (oczekiwane ${expectedCount}), nic nowego  ${usageSuffix()}`);
      }
      return;
    }

    // "Start from this person": everything older than their (oldest) comment is left alone.
    const wanted = cfg.startFromUsername.replace(/^@/, '').trim().toLowerCase();
    const minLikes = cfg.skipIfLikedAtLeast;
    // The API cannot tell *who* liked a comment, only how many likes it has. Only comments written before this run can
    // have been answered by hand with a like; a like on a newer one must not make us skip it.
    const handledByHand = (c) => Date.parse(c.timestamp) < RUN_STARTED;

    // Nothing left to do for a comment that is ours, off-topic, older than the start point, liked by hand, answered,
    // or finished in this run. Lets a routine poll stop reading the list after the first such page.
    const isSettled = (c) => c.username === ownName
      || Boolean(trigger && !trigger.test(dflt(c.text, '')))
      || (startAt !== null && Date.parse(c.timestamp) < startAt)
      || (minLikes > 0 && handledByHand(c) && typeof c.like_count === 'number' && c.like_count >= minLikes)
      || answeredByUs(c, ownName)
      || isDone(progress.comments[c.id]);
    // A complete read is needed when something is unfinished, now and then as a safety net, and until the start point
    // is known (finding it needs the whole list).
    const partialOk = !mustRefresh && (!wanted || startAt !== null);
    dlog(`czytam listę komentarzy: ${partialOk ? 'od najnowszych, do pierwszej strony bez zadań' : 'cała lista'}`);
    const { all, partial, pages } = await fetchComments(partialOk ? isSettled : null);
    expectedCount = typeof count === 'number' ? count : null;
    if (!partial) lastFullAt = Date.now();
    forceFull = true; // stays true if this cycle is cut short by an error; the end of the cycle decides below

    if (wanted && startAt === null) {
      const theirs = stableSort(all.filter((c) => dflt(c.username, '').toLowerCase() === wanted),
        (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      if (theirs.length === 0) die(`Nie znalazłem komentarza od @${wanted} pod tym postem (mediaId ${cfg.mediaId}). Sprawdź pisownię nazwy w "startFromUsername". Nic nie wysłano.`);
      startAt = Date.parse(theirs[0].timestamp);
      log(`start od komentarza @${wanted} z ${plDateTime(new Date(startAt))}${theirs.length > 1 ? ` (ma ich ${theirs.length}, biorę najstarszy)` : ''}`);
    }

    const why = { własne: 0, 'poza filtrem': 0, 'już obsłużone': 0 };
    let todo = stableSort(all.filter((c) => {
      if (c.username === ownName) { why.własne++; return false; }
      if (trigger && !trigger.test(dflt(c.text, ''))) { why['poza filtrem']++; return false; }
      if (answeredByUs(c, ownName) || isDone(progress.comments[c.id])) { why['już obsłużone']++; return false; }
      return true;
    }), (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)); // oldest first

    let beforeStart = 0;
    if (startAt !== null) {
      const n = todo.length;
      todo = todo.filter((c) => Date.parse(c.timestamp) >= startAt);
      beforeStart = n - todo.length;
    }

    let skippedLiked = 0;
    if (minLikes > 0) {
      // If Instagram stops returning like_count we cannot tell answered from unanswered: better to stop than to
      // send the recipe a second time to hundreds of people.
      if (todo.some((c) => handledByHand(c) && typeof c.like_count !== 'number')) {
        die('Włączone jest "skipIfLikedAtLeast", ale Instagram nie zwrócił liczby polubień (like_count) dla części komentarzy, więc nie wiem, które są już obsłużone. Nic nie wysłano. Ustaw "skipIfLikedAtLeast": 0 albo daj znać.');
      }
      const before = todo.length;
      todo = todo.filter((c) => !handledByHand(c) || c.like_count < minLikes);
      skippedLiked = before - todo.length;
    }
    // the nested replies may be incomplete: settle that before sending anything to these comments
    const sure = [];
    let unknownAuthor = 0;
    for (const c of todo) {
      const verdict = moreReplies(c.replies) || repliesOf(c).some((r) => !r.username) ? await checkReplies(c, ownName) : 'none';
      if (verdict === 'none') sure.push(c);
      else if (verdict === 'ours') progress.comments[c.id] = { dm: 'answered', reply: 'answered', like: 'answered' };
      else unknownAuthor++;
    }
    todo = sure;
    lastBeatAt = Date.now();
    log(`komentarzy: ${all.length}${partial ? ` (przeczytane tylko najnowsze, ${pages} str.)` : ` (${pages} str.)`}, do obsłużenia: ${todo.length}`
      + (startAt !== null && !partial ? `, sprzed startu pominięte: ${beforeStart}` : '')
      + (minLikes > 0 && !partial ? `, pominięte jako polubione: ${skippedLiked}` : '')
      + (unknownAuthor ? `, pominięte, bo Instagram nie podał autora odpowiedzi: ${unknownAuthor}` : '')
      + `  ${usageSuffix()}`);
    dlog(`odfiltrowane: ${Object.entries(why).map(([k, v]) => `${k} ${v}`).join(', ')}`
      + `${startAt !== null ? `, sprzed startu ${beforeStart}` : ''}${minLikes > 0 ? `, polubione ${skippedLiked}` : ''}`);
    if (todo.length) dlog(`do obsłużenia (od najstarszego): ${todo.slice(0, 5).map((c) => `@${c.username}`).join(', ')}${todo.length > 5 ? ` … i ${todo.length - 5} kolejnych` : ''}`);
    for (const [i, c] of todo.entries()) {
      if (await handle(c, recipe, `${i + 1}/${todo.length}`) && !DRY && i < todo.length - 1) { // a dry run sends nothing; no pause after the last one
        const [min, max] = cfg.delaySeconds;
        const wait = min + Math.random() * (max - min);
        log(`   ⏳ przerwa ${Math.round(wait)} s przed następną osobą`);
        await sleep(wait * 1000);
      }
    }
    if (todo.length) {
      console.log('');
      log(`══════ koniec tury: przejrzano ${todo.length}. Czuwam; komentarze, które przyszły w międzyczasie, wejdą do następnej tury ══════`);
    }
    // anything still unfinished (e.g. a step that failed and will be retried) -> read the list again next time
    forceFull = todo.some((c) => !isDone(progress.comments[c.id]));
  }

  async function listMedia() {
    const res = await graph('GET', `${IG_ID}/media`, { fields: 'id,media_type,timestamp,comments_count,permalink,caption', limit: 10 });
    for (const m of dflt(res.data, [])) {
      console.log(`${m.id}  ${(m.timestamp || '').slice(0, 10)}  ${m.media_type}  komentarzy: ${m.comments_count}\n   ${dflt(m.caption, '').slice(0, 70).replace(/\n/g, ' ')}\n   ${m.permalink}`);
    }
    console.log('\nSkopiuj id posta do config.json -> "mediaId".');
  }

  // A real "request limit reached" error: our own call count in the last hour is the best estimate of what the app is
  // allowed. Remember 85% of it (never raising a lower value) for the rest of this run, to stay safely under the wall.
  function learnCap() {
    const used = callsInWindow();
    const learned = Math.max(10, Math.floor(used * 0.85));
    if (progress.learnedCap && learned >= progress.learnedCap) return;
    progress.learnedCap = learned;
    log(`zapamiętuję: limit zapytań aplikacji to ok. ${used} na godzinę, do wyłączenia bota trzymam się ${learned}`);
  }

  // Resolves our own username (so we never answer our own comments) and, on Instagram Login, our IG id.
  async function whoAmI() {
    if (IG_LOGIN) {
      const res = await graph('GET', 'me', { fields: 'user_id,username' });
      const me = res.data && res.data[0] != null ? res.data[0] : res; // Meta's docs show a {data:[...]} wrapper; tolerate a flat object too
      IG_ID = coalesce(me.user_id, me.id);
      return me.username;
    }
    if (IG_ID) return (await graph('GET', IG_ID, { fields: 'username' })).username;
    // A Unified Login token belongs to a system user, so /me is not our Instagram account
    const { data = [] } = await graph('GET', 'me/assigned_instagram_accounts', { fields: 'id,username' });
    if (data.length === 0) die('Ten token nie ma dostępu do żadnego konta Instagram. Sprawdź, czy konto jest zawodowe i dodane jako Instagram Tester (README, krok 4).');
    if (data.length > 1) die(`Token obejmuje kilka kont: ${data.map((a) => `@${a.username}=${a.id}`).join(', ')}. Wpisz id wybranego jako IG_USER_ID w .env.`);
    IG_ID = data[0].id;
    return data[0].username;
  }

  async function main() {
    if (!TOKEN) die(`Brak tokena. Wpisz META_TOKEN${SFX} (lub IG_TOKEN${SFX}) do pliku .env (README, krok 4).`);
    let ownName;
    try { ownName = await whoAmI(); } catch (e) {
      if (e instanceof GraphError) die(`Instagram odrzucił token: ${e.message}\nWygeneruj nowy w panelu aplikacji (README, krok 4).`);
      if (e instanceof NetworkError) die(`Brak połączenia z Instagramem (${e.message}).${e.hint} Sprawdź internet i uruchom bota ponownie.`);
      throw e;
    }
    if (args.has('--list')) return listMedia();
    if (!cfg.mediaId) die('Ustaw "mediaId" w config.json. Listę postów pokaże: npm run media');

    const recipe = (await readFile(path.resolve(ROOT, cfg.recipeFile), 'utf8')).trim();
    if (!recipe || recipe.includes('TU WKLEJ')) die(`Wpisz treść przepisu w ${cfg.recipeFile}.`);
    const bytes = Buffer.byteLength(recipe);
    if (bytes > 1000) die(`Przepis ma ${bytes} bajtów, a Instagram pozwala na max 1000 w jednej wiadomości (polskie znaki i emoji liczą się podwójnie/poczwórnie). Skróć go albo wstaw link do pełnego przepisu.`);
    const trigger = cfg.triggerRegex ? new RegExp(cfg.triggerRegex, 'iu') : null;

    if (cfg.publicReply === false) die('"publicReply": false nie działa: bot tylko po publicznej odpowiedzi poznaje, że komentarz jest załatwiony. Usuń to pole z configu.');
    if (cfg.oneDmPerUser === true) log('uwaga: "oneDmPerUser" nie jest już obsługiwane, DM dostaje każdy komentarz bez odpowiedzi');
    log(`konto: @${ownName}, post: ${cfg.mediaId}${DRY ? '  [TRYB PRÓBNY - nic nie wysyłam]' : ''}`);
    if (IG_LOGIN && cfg.likeComments) log('uwaga: lajkowanie komentarzy wyłączone (Instagram Login tego nie obsługuje)');

    let netFails = 0;
    for (;;) {
      try {
        await cycle(recipe, ownName, trigger);
        if (netFails) { log('połączenie wróciło'); netFails = 0; }
      } catch (e) {
        if (e instanceof NetworkError) {
          if (ONCE) die(`Brak połączenia z Instagramem (${e.message}).${e.hint}`);
          netFails++;
          // 15 s, 30 s, 60 s, 2 min, 4 min, then every 5 min until the connection is back
          const wait = Math.min(cfg.networkRetrySeconds * 2 ** (netFails - 1), Math.max(300, cfg.networkRetrySeconds));
          log(`! brak połączenia z Instagramem (${e.message}), próba ${netFails}. Postęp jest zapisany, ponawiam za ${wait} s${e.hint}`);
          await sleep(wait * 1000);
          continue;
        }
        if (!(e instanceof GraphError)) throw e;
        if (e.isAuth) die(`Token wygasł lub jest nieprawidłowy: ${e.message}`);
        if ([4, 17].includes(e.code)) learnCap(); // app-level request limit: remember roughly where it is
        if (!e.isRateLimit) log(`! błąd API: ${e.message}`);
        else if (ONCE) die(`Limit Instagrama: ${e.message}`);
        else { log(`! limit Instagrama (${e.message}) - przerwa 30 min`); await sleep(RATE_LIMIT_PAUSE_MS); continue; }
      }
      if (ONCE) break;
      await sleep(cfg.pollSeconds * (usagePct >= 60 ? 3 : 1) * 1000); // poll less often when the budget is getting tight
    }
  }

  function run() {
    main().catch((e) => {
      if (e instanceof NetworkError) die(`Brak połączenia z Instagramem (${e.message}).${e.hint}`);
      console.error(e);
      process.exit(1);
    });
  }

  return { run };
}

module.exports = { createBot };
