// ============================================================================
//  JARVIS LONG-TERM trend trader (v26). Plain rules, no AI. Same code runs in the cloud trader.
//  The idea: catch the big part of a gold trend. Few trades, held days to weeks, small win rate,
//  big winners. Every trade risks about $100 and aims for 3:1 or better.
//
//   1. TREND     the daily chart decides the side: price vs the daily 50/200 EMA plus daily
//                swing structure (higher highs + higher lows = up). The 4-hour chart has to agree.
//   2. PULLBACK  wait for the 4-hour chart to pull back into the last up (or down) leg —
//                the 0.5 → 0.705 zone of that leg is best (Koa's golden zone), 0.382 → 0.786 is OK.
//   3. TRIGGER   a 4-hour candle closes back in the trend's direction, past the previous candle.
//   4. ECONOMY   the dollar (EUR/USD daily trend): a weak dollar helps gold buys, a strong one sells.
//   5. NEWS      no new trade within 12 hours before a high-impact US event (CPI, NFP, Fed…).
//   Each part adds to a 0-10 score. Only scores of 7+ are traded.
//   Stop: past the pullback's extreme. Target: the next big level that gives 3:1 or more.
//   Running trade: stop to break-even at +1.5R, from +2R it trails behind 4-hour swings.
//   Gives up after 21 days.
// ============================================================================
const Trend = (() => {
  const RISK_USD = 100, MIN_RR = 3, TAKE = 7, MAX_DAYS = 21, NEWS_HOURS = 12;

  const r2 = (n) => Math.round(n * 100) / 100;
  function ema(c, n) {
    const a = 2 / (n + 1), out = [];
    let e = null;
    for (let i = 0; i < c.length; i++) { e = e == null ? c[i].close : e + a * (c[i].close - e); out.push(i >= Math.min(n, c.length) - 1 ? e : null); }
    return out;
  }
  function atr(c, n = 14) {
    let a = null;
    for (let i = 1; i < c.length; i++) {
      const tr = Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
      a = a == null ? tr : a + (tr - a) / n;
    }
    return a || 0;
  }
  // confirmed swing points: a high with k lower highs on each side (and lows the same way)
  function pivots(c, k = 3) {
    const highs = [], lows = [];
    for (let i = k; i < c.length - k; i++) {
      let hi = true, lo = true;
      for (let j = 1; j <= k; j++) {
        if (c[i - j].high >= c[i].high || c[i + j].high > c[i].high) hi = false;
        if (c[i - j].low <= c[i].low || c[i + j].low < c[i].low) lo = false;
      }
      if (hi) highs.push({ i, p: c[i].high });
      if (lo) lows.push({ i, p: c[i].low });
    }
    return { highs, lows };
  }
  // +1 higher highs and higher lows, -1 lower highs and lower lows, 0 mixed
  function structure(c, k = 3) {
    const { highs, lows } = pivots(c, k);
    if (highs.length < 2 || lows.length < 2) return 0;
    const [h1, h2] = highs.slice(-2), [l1, l2] = lows.slice(-2);
    if (h2.p > h1.p && l2.p > l1.p) return 1;
    if (h2.p < h1.p && l2.p < l1.p) return -1;
    return 0;
  }
  const closed = (c) => (c.length && c[c.length - 1].complete === false ? c.slice(0, -1) : c);

  // The dollar: EUR/USD up = dollar weak = good for gold buys. Returns +1 (gold-friendly), -1, or 0.
  function usdView(eur) {
    eur = closed(eur || []);
    if (eur.length < 30) return { v: 0, txt: 'dollar trend unknown' };
    const e = ema(eur, 20), last = eur[eur.length - 1].close, now = e[e.length - 1], before = e[e.length - 6];
    if (last > now && now > before) return { v: 1, txt: 'dollar weakening (EUR/USD rising)' };
    if (last < now && now < before) return { v: -1, txt: 'dollar strengthening (EUR/USD falling)' };
    return { v: 0, txt: 'dollar flat' };
  }
  function newsAhead(events, now) {
    return (events || []).filter((e) => e.country === 'USD' && e.impact === 'High' && e.at > now && e.at - now < NEWS_HOURS * 3600e3);
  }

  // ---- look for a new trade ----
  // D, H4, eur: candles {time, open, high, low, close, complete}. price: {bid, ask}. events: News list.
  function analyze({ D, H4, eur, events = [], price, now = Date.now() }) {
    D = closed(D || []); H4 = closed(H4 || []);
    if (D.length < 60 || H4.length < 80 || !price) return { ok: false, score: 0, why: 'not enough chart data yet' };
    const parts = [], add = (pts, max, txt) => parts.push({ pts, max, txt });
    const dE50 = ema(D, 50), dE200 = ema(D, Math.min(200, D.length - 1));
    const dc = D[D.length - 1].close, d50 = dE50[dE50.length - 1], d200 = dE200[dE200.length - 1];
    const dir = dc > d50 && d50 > d200 ? 1 : dc < d50 && d50 < d200 ? -1 : 0;
    if (!dir) return { ok: false, score: 0, why: 'daily trend unclear (price and the 50/200 EMAs are mixed)' };
    const side = dir > 0 ? 'buy' : 'sell';
    add(1.5, 1.5, `daily ${dir > 0 ? 'up' : 'down'}trend: price ${dir > 0 ? 'above' : 'below'} the 50 and 200 EMA`);
    const dS = structure(D, 3);
    add(dS === dir ? 2 : 0, 2, dS === dir ? `daily ${dir > 0 ? 'higher highs and higher lows' : 'lower highs and lower lows'}` : 'daily swings not confirming yet');

    const hE50 = ema(H4, 50), hE200 = ema(H4, 200);
    const h50 = hE50[hE50.length - 1], h200 = hE200[hE200.length - 1];
    const hDir = h50 > h200 ? 1 : h50 < h200 ? -1 : 0;
    if (hDir !== dir) return { ok: false, dir, score: 0, why: `daily says ${side} but the 4-hour trend disagrees — waiting` };
    add(1.5, 1.5, '4-hour trend agrees');

    // the last leg: extreme in the trend direction over the last 40 4-hour candles, and where it started
    const n = H4.length, look = 40, i0 = n - look;
    let ext = i0;
    for (let i = i0; i < n; i++) if (dir > 0 ? H4[i].high > H4[ext].high : H4[i].low < H4[ext].low) ext = i;
    if (ext >= n - 2) return { ok: false, dir, score: 0, why: `gold is pushing to new ${dir > 0 ? 'highs' : 'lows'} — waiting for a pullback` };
    let start = Math.max(0, ext - look);
    for (let i = Math.max(0, ext - look); i < ext; i++) if (dir > 0 ? H4[i].low < H4[start].low : H4[i].high > H4[start].high) start = i;
    let pb = ext + 1;
    for (let i = ext + 1; i < n; i++) if (dir > 0 ? H4[i].low < H4[pb].low : H4[i].high > H4[pb].high) pb = i;
    const top = dir > 0 ? H4[ext].high : H4[ext].low, base = dir > 0 ? H4[start].low : H4[start].high, pbPx = dir > 0 ? H4[pb].low : H4[pb].high;
    const leg = Math.abs(top - base);
    if (leg <= 0) return { ok: false, dir, score: 0, why: 'no clear leg to pull back into' };
    const depth = Math.abs(top - pbPx) / leg;
    if (depth < 0.3) return { ok: false, dir, score: 0, why: `pullback only ${Math.round(depth * 100)}% so far — waiting for a deeper one` };
    if (depth > 0.85) return { ok: false, dir, score: 0, why: `pullback went ${Math.round(depth * 100)}% — the leg failed` };
    if (n - 1 - pb > 8) return { ok: false, dir, score: 0, why: 'the pullback low is old — no fresh turn' };
    const golden = depth >= 0.5 && depth <= 0.705;
    add(golden ? 1.5 : depth >= 0.382 && depth <= 0.786 ? 0.75 : 0.25, 1.5, `pullback to ${depth.toFixed(3)} of the last leg${golden ? ' (golden zone)' : ''}`);

    // trigger: the last closed 4-hour candle turned back with the trend
    const L = H4[n - 1], P = H4[n - 2], h4atr = atr(H4, 14);
    const turned = dir > 0 ? L.close > P.high && L.close > L.open : L.close < P.low && L.close < L.open;
    if (!turned) return { ok: false, dir, score: 0, why: `in the pullback (${depth.toFixed(2)}) — waiting for a 4-hour candle to close back ${dir > 0 ? 'up' : 'down'}` };
    const rng = L.high - L.low, strong = rng > 0 && (dir > 0 ? (L.close - L.low) / rng : (L.high - L.close) / rng) >= 0.7 && Math.abs(L.close - L.open) >= 0.5 * h4atr;
    add(strong ? 1 : 0.5, 1, strong ? 'strong 4-hour turn candle' : '4-hour turn candle (not a strong one)');

    const usd = usdView(eur);
    add(usd.v === dir ? 1.5 : usd.v === 0 ? 0.75 : 0, 1.5, usd.txt);
    const news = newsAhead(events, now);
    add(news.length ? 0 : 1, 1, news.length ? `high-impact news ahead: ${news[0].title}` : 'no big US news in the next 12 hours');

    // the trade
    const entry = dir > 0 ? price.ask : price.bid;
    const sl = pbPx - dir * 0.3 * h4atr, risk = (entry - sl) * dir;
    const dAtr = atr(D, 14);
    const score = Math.round(parts.reduce((a, p) => a + p.pts, 0) * 10) / 10;
    const base0 = { dir, score, parts, depth };
    if (!(risk > 0)) return { ...base0, ok: false, why: 'price already back past the pullback — no stop room' };
    if (risk > 1.5 * dAtr) return { ...base0, ok: false, why: `stop would be ${r2(risk)} away (over 1.5 daily ATR) — too wide` };
    // target: the first big level (daily swing, prior leg extreme, round $50) that pays 3:1 or more
    const lv = [top, ...pivots(D, 3)[dir > 0 ? 'highs' : 'lows'].map((x) => x.p)];
    for (let k = 1; k <= 12; k++) lv.push((dir > 0 ? Math.ceil(entry / 50) + k : Math.floor(entry / 50) - k) * 50);
    const far = lv.filter((p) => (p - entry) * dir >= MIN_RR * risk).sort((a, b) => (a - b) * dir);
    let tp = far.length && (far[0] - entry) * dir <= 8 * risk ? far[0] : entry + dir * Math.max(MIN_RR, 4) * risk;
    const rr = (tp - entry) * dir / risk;
    const units = Math.max(1, Math.floor(RISK_USD / risk));
    const t = { ...base0, entry: r2(entry), sl: r2(sl), tp: r2(tp), risk: r2(risk), rr: r2(rr), units };
    if (news.length && news[0].at - now < 2 * 3600e3) return { ...t, ok: false, why: `${news[0].title} is less than 2 hours away — not opening a multi-day trade into it` };
    if (score < TAKE) return { ...t, ok: false, why: `${side} setup scored ${score}/10 — needs ${TAKE}` };
    const best = parts.filter((p) => p.pts >= p.max * 0.99).map((p) => p.txt).slice(0, 3).join('; ');
    return { ...t, ok: true, why: `long-term ${side}, score ${score}/10: ${best}` };
  }

  // ---- look after a running trade: returns a new stop (or the same one) ----
  // t: { dir, entry, sl, risk0 }. H4 candles. px = the current close price for that side.
  function trail(t, H4, px) {
    H4 = closed(H4 || []);
    const R = (px - t.entry) * t.dir / t.risk0;
    let sl = t.sl;
    if (R >= 1.5 && (sl - t.entry) * t.dir < 0) sl = t.entry;
    if (R >= 2 && H4.length > 20) {
      const a = atr(H4, 14), pv = pivots(H4.slice(-60), 2)[t.dir > 0 ? 'lows' : 'highs'];
      if (pv.length) {
        const cand = pv[pv.length - 1].p - t.dir * 0.3 * a;
        if ((cand - sl) * t.dir > 0 && (cand - t.entry) * t.dir > 0 && (px - cand) * t.dir > 0) sl = cand;
      }
    }
    return r2(sl);
  }
  const expired = (t, now = Date.now()) => now - t.openedAt > MAX_DAYS * 86400e3;

  return { analyze, trail, expired, usdView, structure, pivots, ema, atr, RISK_USD, MIN_RR, TAKE, MAX_DAYS };
})();
if (typeof module !== 'undefined') module.exports = Trend;
