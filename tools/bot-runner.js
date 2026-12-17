// ============================================================================
//  JARVIS cloud trader — runs on GitHub every 5 minutes (one long run that restarts itself), even when your phone is off.
//  It loads the SAME files the app uses (bias rules, levels, news, brain.botCheck), so it makes the
//  same decisions JARVIS would make in the app:
//    • v24: ONE paper trade EVERY trading day from the VWAP playbook (public/vwap.js): the best-scoring
//      strategy's signal first, any strategy after 1:30 PM, a last-call trade at 2:30 PM if nothing fired
//    • every strategy is practice traded on every signal, so the scores (and the choice) keep learning
//    • entries 6:15 PM → 4 PM New York, the stop never moves
//    • closes its own trade at 4:50 PM New York
//  It never touches your real OANDA account — it only READS prices with the key, and writes its
//  paper trades to bot/trades.json on the "bot-data" branch. The app copies them into your paper P&L.
//  Usage: node tools/bot-runner.js <path to trades.json>
//  Needs env: OANDA_API_KEY, OANDA_ACCOUNT_ID, OANDA_ENV (practice|live)
// ============================================================================
const fs = require('fs'), path = require('path'), vm = require('vm');
const PUB = path.join(__dirname, '..', 'public');
const STATE = process.argv[2] || path.join(__dirname, '..', 'botdata', 'bot', 'trades.json');
const PAGES = 'https://hisakoa2.github.io/jarvis/';
const NY = 'America/New_York';
const out = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };

function readState() {
  try { const s = JSON.parse(fs.readFileSync(STATE, 'utf8')); if (s && s.days) return s; } catch {}
  return { v: 1, enabled: false, heartbeat: 0, check: null, days: {} };
}
function writeState(s) { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 1) + '\n'); }

(async () => {
  const prev = readState();
  // also save straight away when the price feed goes down or comes back, so the app can show it
  const core = (s) => JSON.stringify({ e: s.enabled, d: s.days, l: s.learn && { t: s.learn.tags, n: s.learn.shadows.length, s: s.learn.strats }, down: !!(s.check && /^could not reach/.test(s.check.why || '')), tr: s.trend && { o: s.trend.open && [s.trend.open.sl, s.trend.open.status], h: (s.trend.history || []).length, w: s.trend.check && s.trend.check.why } }, (k, v) => (k === 'lastCheck' || k === 'worst' || k === 'best' ? undefined : v));
  const prevCore = core(prev);
  const key = process.env.OANDA_API_KEY, account = process.env.OANDA_ACCOUNT_ID, env = process.env.OANDA_ENV || 'practice';
  if (!key || !account) {
    console.log('Cloud trader is not set up yet (OANDA_API_KEY / OANDA_ACCOUNT_ID secrets missing).');
    if (prev.enabled) { prev.enabled = false; writeState(prev); out('changed', 1); }
    return;
  }

  // ---- load the app's own code in a sandbox ----
  const store = new Map([['jarvis.oanda', JSON.stringify({ key, account, env })]]);
  const sb = {
    console, Intl, Date, Math, JSON, URLSearchParams, AbortSignal, setTimeout, clearTimeout, Promise, location: { protocol: 'https:', href: PAGES },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    fetch: (url, opts) => fetch(/^https?:/.test(url) ? url : PAGES + url, opts),
  };
  vm.createContext(sb);
  for (const f of ['sessions.js', 'bias-rules.js', 'data.js', 'news.js', 'lexicon.js', 'vwap.js', 'learn.js', 'brain.js', 'trend.js']) vm.runInContext(fs.readFileSync(path.join(PUB, f), 'utf8'), sb, { filename: f });
  const { Sessions, Data, News, Brain, Learn, Playbook, Trend } = vm.runInContext('({ Sessions, Data, News, Brain, Learn, Playbook, Trend })', sb);
  const sessions = JSON.parse(fs.readFileSync(path.join(PUB, 'config', 'sessions.json'), 'utf8'));

  const now = Date.now();
  const dayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date(ms));
  const tradeDay = (ms) => dayKey(ms + 6 * 3600e3); // 6 PM → 5 PM New York, keyed by the date it ends on
  const endOf = (day) => { const [y, m, d] = day.slice(0, 10).split('-').map(Number); return Sessions.zonedToUtc(y, m, d, 16, 50, NY); };

  const st = { ...prev, enabled: true, heartbeat: now };
  // v25 phone alerts: collected during this check, sent at the end
  const notes = [];
  const nm = (k) => (Playbook && Playbook.STRATS && Playbook.STRATS[k] ? Playbook.STRATS[k].name : k);
  const side = (d) => (d > 0 ? 'BUY' : 'SELL');
  st.learn = Learn.ensure(prev.learn);
  const L = st.learn;
  try { await News.load(true); console.log('News events loaded:', News.ok()); } catch (e) { console.log('News not loaded:', e.message); }
  let g;
  try { g = await Data.snapshot({ forceCandles: true, sessions }); } catch (e) {
    console.log('Could not get prices:', e.message);
    st.check = { at: now, ok: false, why: 'could not reach OANDA', err: String(e.message || e).slice(0, 160) };
    const changed = now - (prev.heartbeat || 0) > 55 * 60e3 || prevCore !== core(st);
    if (!changed) st.heartbeat = prev.heartbeat || 0;
    writeState(st); out('changed', changed ? 1 : 0);
    return;
  }

  if (st.check && /^could not reach/.test(st.check.why || '')) st.check = { at: now, ok: false, why: 'prices are back' };

  // ---- 1. look after an open trade: stop, target, or 4:50 PM close ----
  for (const [day, t] of Object.entries(st.days)) {
    if (t.status !== 'open') continue;
    const end = endOf(day);
    let candles = [];
    try { candles = await Data.candlesSince(t.lastCheck || t.openedAt); } catch {}
    for (const c of candles) {
      if (c.t + 300e3 <= (t.lastCheck || t.openedAt)) continue;
      if (c.t >= end) { t.exit = t.dir > 0 ? c.bc : c.ac; t.reason = 'session_end'; t.closedAt = end; break; }
      // deepest drawdown / best profit price while the trade was open (for the calendar)
      const adv = t.dir > 0 ? c.bl : c.ah, fav = t.dir > 0 ? c.bh : c.al;
      t.worst = t.worst == null ? adv : t.dir > 0 ? Math.min(t.worst, adv) : Math.max(t.worst, adv);
      t.best = t.best == null ? fav : t.dir > 0 ? Math.max(t.best, fav) : Math.min(t.best, fav);
      // if one 5-minute candle touches both, assume the stop (the cautious answer)
      if (t.dir > 0) { if (c.bl <= t.sl) { t.exit = t.sl; t.reason = 'stop'; } else if (c.bh >= t.tp) { t.exit = t.tp; t.reason = 'tp'; } }
      else { if (c.ah >= t.sl) { t.exit = t.sl; t.reason = 'stop'; } else if (c.al <= t.tp) { t.exit = t.tp; t.reason = 'tp'; } }
      if (t.exit != null) { t.closedAt = Math.min(c.t + 300e3, now); break; }
      t.lastCheck = c.t;
    }
    if (t.exit == null && now >= end) { t.exit = t.dir > 0 ? g.price.bid : g.price.ask; t.reason = 'session_end'; t.closedAt = now; }
    if (t.exit != null) {
      t.status = 'closed';
      t.exit = Math.round(t.exit * 100) / 100;
      t.result = Math.round((t.exit - t.entry) * t.dir * 100) / 100; // $ per unit
      console.log(`Closed ${day}: ${t.dir > 0 ? 'BUY' : 'SELL'} ${t.entry} → ${t.exit} (${t.reason})`);
      // v22: learn from it right away + write down why it won / lost
      const rv = Learn.review(t);
      t.lesson = { win: t.result > 0, reasons: rv.reasons, pending: !!rv.pending };
      if (t.strat) Playbook.learn(L, t.strat, t.sess || Playbook.sessOf(t.openedAt), Playbook.rOf(t, t.exit), 'real', now);
      if (t.tags && t.tags.length && t.reason !== 'session_end') Learn.record(L, t.tags, t.result > 0, 'real', now);
      else if (t.tags && t.tags.length) Learn.record(L, t.tags, t.result > 0, 'shadow', now); // session-end close: counts half
      L.log.push({ at: now, day, win: t.result > 0, reasons: rv.reasons });
      while (L.log.length > 50) L.log.shift();
      console.log(`Lesson: ${rv.reasons.join('; ')}`);
      const R = t.risk ? Math.round((t.result / t.risk) * 10) / 10 : 0;
      const how = t.reason === 'tp' ? 'Target hit' : t.reason === 'stop' ? 'Stopped out' : 'Closed at the 4:50 PM cut-off';
      notes.push({ tag: `close-${t.id}`, title: `${t.result > 0 ? '✅' : '❌'} ${how}: ${R > 0 ? '+' : ''}${R}R`, body: `${side(t.dir)} ${t.entry} → ${t.exit}. ${t.result > 0 ? 'Nicely done, sir.' : 'On to the next one, sir.'}` });
    }
  }

  // ---- 1b. 3 hours after a stop-out: did price hit the target anyway? Then the stop was too tight ----
  for (const t of Object.values(st.days)) {
    if (!t.lesson || !t.lesson.pending || now < t.closedAt + 3 * 3600e3) continue;
    let cs = []; try { cs = await Data.candlesSince(t.closedAt); } catch { continue; }
    if (Learn.lateCheck(t, cs)) { t.lesson.reasons.push('stop was too tight: price hit the target within 3 hours of stopping out'); console.log(`Lesson ${t.id}: stop too tight`); }
    t.lesson.pending = false;
  }

  // ---- 1c. settle practice trades ----
  if (L.shadows.length) {
    let cs = []; try { cs = await Data.candlesSince(Math.min(...L.shadows.map((x) => x.at))); } catch {}
    const n = Learn.resolveShadows(L, cs, now, endOf);
    if (n) console.log(`Practice trades settled: ${n} (watching ${L.shadows.length})`);
  }

  // ---- 2. v24: the VWAP playbook — every signal is practice traded, and the day ALWAYS gets one real trade ----
  const day = tradeDay(now);
  const busy = Object.values(st.days).some((t) => t.status === 'open');
  const slot = st.days[day] ? null : day;
  const ctx = { tz: NY, title: '', sessions, projects: [], gold: () => g, riskPct: 1, news: News };
  const c = Brain.botCheck(ctx, { learn: L, shadow: true });
  let bars = [];
  try { bars = await Data.bars15(300); } catch (e) { console.log('No 15m candles:', e.message); }
  const price = { bid: g.price.bid, ask: g.price.ask };
  const sigs = bars.length ? Playbook.signals(bars, price, now) : [];
  // the old bias + score rules stay in the playbook as one more strategy ("classic")
  if (c.ok) sigs.push({ strat: 'classic', dir: c.dir, entry: c.dir > 0 ? price.ask : price.bid, sl: c.sl, tp: c.tp, risk: Math.abs((c.dir > 0 ? price.ask : price.bid) - c.sl), bar: Math.floor(now / 900e3) * 900e3, sess: Playbook.sessOf(now), why: c.why, tags: c.tags });
  // practice trade every strategy that fired (once per 15m candle each)
  const r2 = (n) => Math.round(n * 100) / 100;
  const fresh = []; // signals that just appeared this check (for the "setup forming" alert)
  for (const s of sigs) {
    if (L.acted[s.strat] === s.bar) continue;
    if (Learn.addShadow(L, { day, at: now, strat: s.strat, sess: s.sess, dir: s.dir, tags: s.tags || [], entry: r2(s.entry), sl: r2(s.sl), tp: r2(s.tp) })) { L.acted[s.strat] = s.bar; fresh.push(s); console.log(`Practice trade (${s.strat}): ${s.dir > 0 ? 'BUY' : 'SELL'} @ ${r2(s.entry)} SL ${r2(s.sl)} TP ${r2(s.tp)}`); }
  }
  // the old classic practice trade (looser score) still feeds the tag learning
  if (c.shadow && !c.ok && L.acted.classic_shadow !== Math.floor(now / 3600e3)) {
    if (Learn.addShadow(L, { day, at: now, strat: 'classic', sess: Playbook.sessOf(now), dir: c.dir, tags: c.tags, entry: r2(c.shadow.entry), sl: r2(c.shadow.sl), tp: r2(c.shadow.tp) })) L.acted.classic_shadow = Math.floor(now / 3600e3);
  }
  if (slot && !busy && g.price.tradeable) {
    const newsClose = /high-impact news/.test(c.why || '');
    const d = Playbook.decide(L, sigs, now, { bars, price, newsClose });
    st.check = { at: now, ok: !!d.take, why: d.take ? 'took the trade' : d.why };
    if (d.take) {
      const s = d.take, entry = s.dir > 0 ? price.ask : price.bid, risk = Math.abs(entry - s.sl);
      st.days[slot] = { id: `${day}-${s.dir > 0 ? 'B' : 'S'}`, status: 'open', strat: s.strat, sess: s.sess, dir: s.dir, entry: r2(entry), sl: r2(s.sl), tp: r2(s.tp), risk: r2(risk), rr: r2(Math.abs(s.tp - entry) / risk), why: d.why, tags: s.tags || [], openedAt: now, lastCheck: now };
      L.acted[s.strat] = s.bar;
      L.shadows = L.shadows.filter((x) => !(x.at === now && x.strat === s.strat)); // it's a real trade now — don't count it twice
      console.log(`Opened ${slot} (${s.strat}): ${s.dir > 0 ? 'BUY' : 'SELL'} @ ${r2(entry)} SL ${r2(s.sl)} TP ${r2(s.tp)} — ${d.why}`);
      notes.push({ tag: `open-${st.days[slot].id}`, title: `🎯 JARVIS took a ${side(s.dir)}`, body: `${side(s.dir)} gold @ ${r2(entry)} · SL ${r2(s.sl)} · TP ${r2(s.tp)} (1:${r2(Math.abs(s.tp - entry) / risk)}). ${nm(s.strat)}.` });
    } else {
      console.log(`No trade yet: ${d.why}`);
      // a setup just showed up but JARVIS is still waiting on it: heads-up, at most 3 a day
      const a = (st.alerts && st.alerts.day === day) ? st.alerts : { day, forming: 0 };
      if (fresh.length && a.forming < 3) {
        const f = fresh[0];
        a.forming++; st.alerts = a;
        notes.push({ tag: `form-${day}-${a.forming}`, title: `👀 Setup forming: ${side(f.dir)}`, body: `${nm(f.strat)} near ${r2(f.entry)}. JARVIS may take it, sir.` });
      }
    }
  }
  Playbook.snapshot(L, day);

  // ---- v26: LONG-TERM trend trader — its own paper account, separate from the day trade above ----
  try { await longTerm(); } catch (e) { console.log('Long-term check failed:', e.message); }
  async function longTerm() {
    const T = st.trend = st.trend || { open: null, history: [], check: null, lastBar: 0 };
    const H4 = await Data.bars('H4', 300);
    // 1. the running trade: stop / target on 5-minute candles, then trail the stop, then the 21-day limit
    const o = T.open;
    if (o) {
      let cs = [];
      try { cs = await Data.candlesSince(o.lastCheck || o.openedAt); } catch {}
      for (const c of cs) {
        if (c.t + 300e3 <= (o.lastCheck || o.openedAt)) continue;
        const adv = o.dir > 0 ? c.bl : c.ah, fav = o.dir > 0 ? c.bh : c.al;
        o.worst = o.worst == null ? adv : o.dir > 0 ? Math.min(o.worst, adv) : Math.max(o.worst, adv);
        o.best = o.best == null ? fav : o.dir > 0 ? Math.max(o.best, fav) : Math.min(o.best, fav);
        if (o.dir > 0) { if (c.bl <= o.sl) { o.exit = o.sl; o.reason = o.sl >= o.entry ? 'stop_profit' : 'stop'; } else if (c.bh >= o.tp) { o.exit = o.tp; o.reason = 'tp'; } }
        else { if (c.ah >= o.sl) { o.exit = o.sl; o.reason = o.sl <= o.entry ? 'stop_profit' : 'stop'; } else if (c.al <= o.tp) { o.exit = o.tp; o.reason = 'tp'; } }
        if (o.exit != null) { o.closedAt = Math.min(c.t + 300e3, now); break; }
        o.lastCheck = c.t;
      }
      const px = o.dir > 0 ? g.price.bid : g.price.ask;
      if (o.exit == null && Trend.expired(o, now)) { o.exit = px; o.reason = 'session_end'; o.closedAt = now; }
      if (o.exit == null) {
        const nsl = Trend.trail(o, H4, px);
        if (nsl !== o.sl) { console.log(`Long-term stop moved ${o.sl} → ${nsl}`); notes.push({ tag: `lt-sl-${o.id}`, title: '🛡️ Long-term stop moved', body: `Stop now ${nsl}${(nsl - o.entry) * o.dir >= 0 ? ' — the trade is risk-free' : ''}.` }); o.sl = nsl; }
      } else {
        o.status = 'closed'; o.exit = r2(o.exit);
        o.result = r2((o.exit - o.entry) * o.dir); o.usd = r2(o.result * o.units); o.R = r2(o.result / o.risk0);
        T.history.unshift(o); T.history = T.history.slice(0, 50); T.open = null;
        console.log(`Long-term trade closed (${o.reason}): ${o.R}R, $${o.usd}`);
        notes.push({ tag: `lt-close-${o.id}`, title: `${o.usd >= 0 ? '✅' : '❌'} Long-term ${side(o.dir)} closed`, body: `${o.reason === 'tp' ? 'Target hit' : o.reason === 'session_end' ? '21-day limit' : 'Stopped'} @ ${o.exit} · ${o.usd >= 0 ? '+' : '−'}$${Math.abs(o.usd)} (${o.R}R).` });
      }
    }
    // 2. a new trade — checked once per closed 4-hour candle, only when nothing is open
    const last = H4.filter((c) => c.complete !== false).pop();
    if (T.open || !last || last.time === T.lastBar || !g.price.tradeable) return;
    T.lastBar = last.time;
    let D = [], eur = [];
    try { D = await Data.bars('D', 300); } catch {}
    try { eur = await Data.bars('D', 60, 'EUR_USD'); } catch (e) { console.log('EUR/USD not available:', e.message); }
    const a = Trend.analyze({ D, H4, eur, events: News.all(), price: g.price, now });
    T.check = { at: now, ok: a.ok, why: a.why, score: a.score || 0, dir: a.dir || 0 };
    console.log(`Long-term check: ${a.why}`);
    if (!a.ok) return;
    const id = `LT-${new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date(now))}-${a.dir > 0 ? 'B' : 'S'}`;
    T.open = { id, status: 'open', dir: a.dir, entry: a.entry, sl: a.sl, sl0: a.sl, tp: a.tp, risk0: a.risk, rr: a.rr, units: a.units, score: a.score, why: a.why, parts: a.parts, openedAt: now, lastCheck: now };
    notes.push({ tag: `lt-open-${id}`, title: `🧭 Long-term ${side(a.dir)} taken`, body: `${side(a.dir)} gold @ ${a.entry} · SL ${a.sl} · TP ${a.tp} (1:${a.rr}) · ${a.units} oz ≈ $${Math.round(a.units * a.risk)} risk. Score ${a.score}/10.` });
  }

  // keep the last 60 trading days
  const ks = Object.keys(st.days).sort(); while (ks.length > 60) delete st.days[ks.shift()];
  // only commit when something real changed, or hourly so the app knows the cloud trader is alive.
  // The heartbeat only moves forward when we actually save, otherwise the hourly save never comes due.
  const changed = prevCore !== core(st) || now - (prev.heartbeat || 0) > 55 * 60e3;
  if (!changed) st.heartbeat = prev.heartbeat || 0;
  writeState(st);
  out('changed', changed ? 1 : 0);
  await sendAlerts(notes);
})().catch((e) => { console.error(e); process.exitCode = 1; });

// ---- v25: phone alerts (Web Push). Needs the VAPID_PRIVATE_KEY + PUSH_SUBSCRIPTION secrets
//      (Set up phone alerts.bat). The public half of the key lives in public/push-key.js.
async function sendAlerts(notes) {
  if (!notes.length) return;
  const priv = process.env.VAPID_PRIVATE_KEY, subRaw = process.env.PUSH_SUBSCRIPTION;
  if (!priv || !subRaw) { console.log(`Phone alerts not set up — skipped ${notes.length}: ${notes.map((n) => n.title).join(' | ')}`); return; }
  let webpush;
  try { webpush = require('web-push'); } catch { console.log('web-push not installed — alerts skipped'); return; }
  const m = /JARVIS_PUSH_KEY\s*=\s*'([^']+)'/.exec(fs.readFileSync(path.join(PUB, 'push-key.js'), 'utf8'));
  if (!m) { console.log('public/push-key.js missing — alerts skipped'); return; }
  webpush.setVapidDetails('https://hisakoa2.github.io/jarvis/', m[1], priv.trim());
  // one code or several (one per line / comma) — each is base64url JSON, or plain JSON
  const subs = [];
  for (const part of subRaw.split(/[\s,]+/).filter(Boolean)) {
    try { subs.push(JSON.parse(part.startsWith('{') ? part : Buffer.from(part, 'base64url').toString('utf8'))); } catch { console.log('An alert code could not be read'); }
  }
  for (const n of notes) for (const sub of subs) {
    try { await webpush.sendNotification(sub, JSON.stringify(n), { TTL: 6 * 3600, urgency: 'high' }); console.log(`Alert sent: ${n.title}`); }
    catch (e) { console.log(`Alert failed (${e.statusCode || ''}): ${String(e.body || e.message).slice(0, 120)}`); }
  }
}
