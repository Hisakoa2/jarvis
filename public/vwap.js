// v24: JARVIS's VWAP playbook — one paper trade EVERY trading day, picked by what has been working.
//
// In plain words:
//   • VWAP is Koa's TradingView setup: anchored at the 6 PM New York session open, source hlc3,
//     standard-deviation bands 1 / 2 / 3, on the 15-minute chart.
//   • JARVIS has several ways to trade it (the "playbook"). EVERY time one of them fires, it is practice
//     traded, so every strategy builds a real track record several times a week, not once a month.
//   • The real trade of the day goes to the #1 strategy (newer results count more). The band-1 breakout starts
//     as #1; another strategy only takes over once its record beats it by 0.5R a trade. If #1 hasn't fired by
//     1:30 PM New York, the next signal from ANY strategy is taken.
//     If it's 2:30 PM and still nothing, a last-call trade is taken with the VWAP side. So: a trade every day.
//   • Losing strategies sink in the ranking and stop getting the real trade; winners rise. A strategy that
//     keeps losing in one session (say band-3 reversals in Asia) gets skipped there until it recovers.
//
// Starting records come from a 2-year backtest on OANDA gold 15m candles (Dec 2024 → Dec 2026, spread included,
// one trade a day, stop-first when a candle touches both). Average result per trade, in R (1R = the stop):
//   band-1 breakout (London/NY hours) +0.10R · band-3 reversal −0.05R · VWAP pullback −0.04R · band-2 reversal −0.19R
// None of these is a proven edge yet — that's exactly why it keeps score and moves money to what works.
const Playbook = (() => {
  const NY = 'America/New_York';
  const STRATS = {
    break1: { name: 'VWAP band-1 breakout', prior: 0.095, hours: 'lnny', tpR: 2 },
    fade3: { name: 'band-3 reversal', prior: -0.053, hours: 'all', tpR: 1.5 },
    pull: { name: 'VWAP pullback with the trend', prior: -0.038, hours: 'all', tpR: 2 },
    fade2: { name: 'band-2 reversal', prior: -0.186, hours: 'all', tpR: 2 },
    classic: { name: 'bias + score setup (old rules)', prior: 0, hours: 'all', tpR: 2 },
    lastcall: { name: 'last-call VWAP-side trade', prior: -0.05, hours: 'all', tpR: 1.5 },
  };
  const PRIOR_N = 8;          // the backtest counts like 8 trades, so live results take over within a couple of weeks
  const DECAY = 0.98;         // each new result shrinks older ones by 2% (faster made it chase streaks in the replay)
  const BUF = 0.3;            // stop goes 0.3 × ATR(15m) past the candle extreme
  const DEADLINE = 19.5 * 60; // 1:30 PM NY, in minutes since the 6 PM open
  const LASTCALL = 20.5 * 60; // 2:30 PM NY
  const CLOSE = 22 * 60;      // 4:00 PM NY — no new trades after this

  // New York clock parts, cached per minute (Intl is slow and the same candles are looked at every 5 minutes)
  const FMT = new Intl.DateTimeFormat('en-US', { timeZone: NY, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const PC = new Map();
  const parts = (ms) => { const k = Math.floor(ms / 60e3); let v = PC.get(k); if (!v) { const p = Object.fromEntries(FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value])); v = { h: +p.hour % 24, mi: +p.minute, date: `${p.year}-${p.month}-${p.day}` }; if (PC.size > 20000) PC.clear(); PC.set(k, v); } return v; };
  const tradeDay = (ms) => parts(ms + 6 * 3600e3).date;
  // minutes since the 6 PM New York open (0 … 1380)
  const since6 = (ms) => { const p = parts(ms); return ((p.h * 60 + p.mi) - 18 * 60 + 1440) % 1440; };
  const sessOf = (ms) => { const p = parts(ms), m = p.h * 60 + p.mi; return m >= 18 * 60 || m < 3 * 60 ? 'asia' : m < 8 * 60 ? 'london' : m < 11 * 60 + 30 ? 'ny_am' : 'ny_pm'; };
  const inHours = (ms, h) => { if (h !== 'lnny') return true; const p = parts(ms), m = p.h * 60 + p.mi; return m >= 2 * 60 && m < 15 * 60; };

  // ---- learning state (lives inside Learn's object as L.strats) ----
  function ensure(L) {
    L.strats = L.strats || {};
    for (const [k, s] of Object.entries(STRATS)) if (!L.strats[k]) L.strats[k] = { n: PRIOR_N, s: s.prior * PRIOR_N, w: 0, l: 0, rw: 0, rl: 0, at: 0 };
    L.combos = L.combos || {}; // strategy + session, e.g. "fade3|asia"
    L.curve = L.curve || [];   // daily snapshot of the scores, so the learning curve can be seen
    L.acted = L.acted || {};   // last 15m candle each strategy was practice traded on
    return L;
  }
  const scoreOf = (s) => (s ? s.s / (s.n + 3) : 0);
  // The band-1 breakout is the "home" strategy (best over 2 years). Another strategy only takes over once its
  // record beats it by a clear margin — in the replay, hopping between strategies on short streaks lost money.
  const HOME = 'break1', MARGIN = 0.5;
  const rankScore = (L, k) => scoreOf(L.strats[k]) + (k === HOME ? MARGIN : 0);
  function ranked(L) { ensure(L); return Object.keys(STRATS).filter((k) => k !== 'lastcall').sort((a, b) => rankScore(L, b) - rankScore(L, a)); }
  // R: the trade's result in units of its stop (+2 = hit a 1:2 target, −1 = stopped out)
  function learn(L, strat, sess, R, kind, at) {
    ensure(L);
    const s = L.strats[strat]; if (!s || !isFinite(R)) return;
    s.n = s.n * DECAY + 1; s.s = s.s * DECAY + R;
    if (R > 0) s.w++; else s.l++;
    if (kind === 'real') { if (R > 0) s.rw++; else s.rl++; }
    s.n = Math.round(s.n * 1000) / 1000; s.s = Math.round(s.s * 1000) / 1000; s.at = at;
    const ck = `${strat}|${sess}`, c = L.combos[ck] || (L.combos[ck] = { n: 0, s: 0 });
    c.n = Math.round((c.n * DECAY + 1) * 1000) / 1000; c.s = Math.round((c.s * DECAY + R) * 1000) / 1000;
  }
  function snapshot(L, day) {
    ensure(L);
    if (L.curve.length && L.curve[L.curve.length - 1].day === day) L.curve.pop();
    L.curve.push({ day, s: Object.fromEntries(Object.keys(STRATS).map((k) => [k, Math.round(scoreOf(L.strats[k]) * 1000) / 1000])) });
    while (L.curve.length > 90) L.curve.shift();
  }

  // ---- VWAP + bands from 15m bid/ask candles {t, v, bo,bh,bl,bc, ao,ah,al,ac, complete} ----
  function annotate(bars) {
    const out = []; let day = null, sv = 0, sx = 0, sx2 = 0, atr = null, pc = null;
    for (const b of bars) {
      if (b.complete === false) continue;
      const k = tradeDay(b.t);
      if (k !== day) { day = k; sv = sx = sx2 = 0; }
      const mh = (b.bh + b.ah) / 2, ml = (b.bl + b.al) / 2, mc = (b.bc + b.ac) / 2;
      const src = (mh + ml + mc) / 3, v = Math.max(1, b.v || 1);
      sv += v; sx += v * src; sx2 += v * src * src;
      const vw = sx / sv, sd = Math.sqrt(Math.max(0, sx2 / sv - vw * vw));
      const tr = pc == null ? b.bh - b.bl : Math.max(b.bh - b.bl, Math.abs(b.bh - pc), Math.abs(b.bl - pc));
      atr = atr == null ? tr : atr + (tr - atr) / 14; pc = mc;
      out.push({ ...b, day: k, mc, vw, sd, atr });
    }
    // 200-period EMA on the 15m (≈ the 1H 50 EMA) for the trend filter
    let e = null; const a = 2 / 201; for (const c of out) { c.ema = e; e = e == null ? c.mc : e + a * (c.mc - e); }
    let n = 0, d = null; for (const c of out) { if (c.day !== d) { d = c.day; n = 0; } c.n = n++; }
    return out;
  }
  // the levels right now (for the app / chat): VWAP and bands 1–3
  function levels(bars) {
    const a = annotate(bars), c = a[a.length - 1]; if (!c) return null;
    const L = { vwap: c.vw, sd: c.sd, day: c.day, at: c.t };
    for (const k of [1, 2, 3]) { L['u' + k] = c.vw + k * c.sd; L['l' + k] = c.vw - k * c.sd; }
    return L;
  }

  // Signals on the last CLOSED 15m candle. price = { bid, ask } now.
  function signals(bars, price, now) {
    const a = annotate(bars), c = a[a.length - 1];
    if (!c || c.n < 4 || !(c.sd > 0.5)) return [];
    if (now - (c.t + 15 * 60e3) > 20 * 60e3) return []; // candle is stale (feed lag) — don't act on old news
    const sigs = [];
    const add = (strat, dir, ext) => {
      const S = STRATS[strat];
      if (!inHours(c.t, S.hours)) return;
      const entry = dir > 0 ? price.ask : price.bid;
      const sl = dir > 0 ? ext - BUF * c.atr : ext + BUF * c.atr;
      const risk = (entry - sl) * dir; if (!(risk > 0.3)) return;
      const tp = entry + dir * S.tpR * risk;
      sigs.push({ strat, dir, entry, sl, tp, risk, bar: c.t, sess: sessOf(c.t), why: whyOf(strat, dir, c) });
    };
    const U = (k) => c.vw + k * c.sd, D = (k) => c.vw - k * c.sd;
    // band-1 breakout: a 15m candle CLOSES beyond band 1 → go with it, stop past VWAP
    if (c.mc > U(1)) add('break1', 1, Math.min(c.bl, c.vw)); else if (c.mc < D(1)) add('break1', -1, Math.max(c.ah, c.vw));
    // band-3 / band-2 reversal: wick through the band, close back inside, candle body turning
    for (const [strat, k] of [['fade3', 3], ['fade2', 2]]) {
      if (c.bh >= U(k) && c.mc < U(k) && c.mc < c.bo) add(strat, -1, c.ah);
      else if (c.al <= D(k) && c.mc > D(k) && c.mc > c.ao) add(strat, 1, c.bl);
    }
    // VWAP pullback with the trend: above the 200 EMA, dips to VWAP and closes back above (mirror for sells)
    if (c.ema != null) {
      if (c.mc > c.ema && c.bl <= c.vw && c.mc > c.vw && c.mc > c.ao) add('pull', 1, c.bl);
      else if (c.mc < c.ema && c.ah >= c.vw && c.mc < c.vw && c.mc < c.bo) add('pull', -1, c.ah);
    }
    return sigs;
  }
  function whyOf(strat, dir, c) {
    const side = dir > 0 ? 'buy' : 'sell';
    if (strat === 'break1') return `${side}: 15m candle closed ${dir > 0 ? 'above' : 'below'} VWAP band 1 (${(dir > 0 ? c.vw + c.sd : c.vw - c.sd).toFixed(2)}), stop past VWAP ${c.vw.toFixed(2)}`;
    if (strat === 'fade3' || strat === 'fade2') { const k = strat === 'fade3' ? 3 : 2; return `${side}: price pierced band ${k} (${(dir > 0 ? c.vw - k * c.sd : c.vw + k * c.sd).toFixed(2)}) and closed back inside — reversal toward VWAP`; }
    if (strat === 'pull') return `${side}: trend ${dir > 0 ? 'up' : 'down'}, price tagged VWAP ${c.vw.toFixed(2)} and bounced`;
    return side;
  }
  // last call: no trade by 2:30 PM → trade the side of VWAP price is on, stop past VWAP (at least 1 ATR)
  function lastCall(bars, price) {
    const a = annotate(bars), c = a[a.length - 1]; if (!c) return null;
    const mid = (price.bid + price.ask) / 2, dir = mid >= c.vw ? 1 : -1;
    const entry = dir > 0 ? price.ask : price.bid;
    let sl = dir > 0 ? Math.min(c.vw, entry - c.atr) - BUF * c.atr : Math.max(c.vw, entry + c.atr) + BUF * c.atr;
    if ((entry - sl) * dir > 4 * c.atr) sl = entry - dir * 4 * c.atr; // keep it sane on wide days
    const risk = (entry - sl) * dir;
    return { strat: 'lastcall', dir, entry, sl, tp: entry + dir * STRATS.lastcall.tpR * risk, risk, bar: c.t, sess: sessOf(c.t), why: `${dir > 0 ? 'buy' : 'sell'}: last call — no setup fired today, so trading with the VWAP side (price ${dir > 0 ? 'above' : 'below'} VWAP ${c.vw.toFixed(2)})` };
  }

  // Decide the day's real trade. sigs = signals() plus the classic setup if it's valid.
  // Returns { take, why } — take is a signal or null.
  function decide(L, sigs, now, opt = {}) {
    ensure(L);
    const m = since6(now);
    if (m < 15 || m >= CLOSE) return { take: null, why: 'outside the trading window (6:15 PM to 4 PM New York)' };
    const order = ranked(L), rank = (k) => order.indexOf(k);
    const comboBad = (s) => { const c = L.combos[`${s.strat}|${s.sess}`]; return c && c.n >= 6 && c.s / (c.n + 3) < -0.3; };
    const sorted = sigs.slice().sort((x, y) => rank(x.strat) - rank(y.strat));
    const tag = (s) => `#${rank(s.strat) + 1} ${STRATS[s.strat].name}, scoring ${scoreOf(L.strats[s.strat]).toFixed(2)}R a trade`;
    if (opt.newsClose && m < LASTCALL + 60) return { take: null, why: 'high-impact news is too close — waiting' };
    // the #1 strategy takes it any time — unless it keeps losing in this session
    const lead = sorted.find((s) => rank(s.strat) === 0 && !comboBad(s));
    if (lead) return { take: lead, why: `${lead.why} · ${tag(lead)}` };
    // after 11 AM New York: any strategy that fired, best-ranked first
    if (m >= DEADLINE && sorted.length) return { take: sorted[0], why: `${sorted[0].why} · ${tag(sorted[0])} (after 1:30 PM, taking the best one that fired)` };
    // 2:30 PM New York and still nothing: last call, so the day always gets a trade
    if (m >= LASTCALL && opt.bars && opt.price) { const lc = lastCall(opt.bars, opt.price); if (lc && lc.risk > 0.3) return { take: lc, why: lc.why }; }
    const fired = sorted.length ? `${sorted.map((s) => STRATS[s.strat].name).join(', ')} fired but ${sorted.length > 1 ? "aren't" : "isn't"} leading yet` : 'no VWAP setup on this candle';
    return { take: null, why: `${fired}; leader: ${STRATS[order[0]].name}. ${m < DEADLINE ? 'Any setup counts after 1:30 PM' : 'Last call at 2:30 PM'}` };
  }

  // the trade's R from its exit
  const rOf = (t, exit) => ((exit - t.entry) * t.dir) / Math.abs(t.entry - t.sl);

  // a loss review line that explains it in VWAP terms
  function lesson(t, bestR) {
    const r = [];
    const win = t.result > 0;
    if (t.strat === 'break1') r.push(win ? 'the breakout through band 1 followed through' : bestR != null && bestR < 0.25 ? 'the band-1 breakout never followed through (fake breakout)' : 'the breakout ran, then fell back toward VWAP');
    else if (t.strat === 'fade3' || t.strat === 'fade2') r.push(win ? 'price snapped back from the outer band' : 'it was a trend day — price kept walking the band instead of reversing');
    else if (t.strat === 'pull') r.push(win ? 'VWAP held as support/resistance' : 'VWAP did not hold — the trend was weaker than it looked');
    else if (t.strat === 'lastcall') r.push(win ? 'the VWAP side carried into the close' : 'the late-day VWAP-side trade got chopped');
    return r;
  }

  function summary(L) {
    ensure(L);
    const order = ranked(L);
    return order.map((k, i) => { const s = L.strats[k]; return { k, rank: i + 1, name: STRATS[k].name, score: scoreOf(s), wins: s.w, losses: s.l, realW: s.rw, realL: s.rl }; });
  }

  return { STRATS, ensure, ranked, learn, snapshot, annotate, levels, signals, lastCall, decide, rOf, lesson, summary, scoreOf, tradeDay, since6, sessOf };
})();
if (typeof module !== 'undefined') module.exports = Playbook;
