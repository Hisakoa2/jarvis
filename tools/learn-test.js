// node tools/learn-test.js — checks the v22 learning system behaves sensibly
const Learn = require('../public/learn.js');
let pass = 0, fail = 0;
const ok = (c, msg) => { if (c) pass++; else { fail++; console.log('✕ ' + msg); } };

// 1. a fresh brain changes nothing
let L = Learn.fresh();
const asiaSell = ['bias_with', 'h4_against', 'sess:asia', 'dir:sell'];
const goodBuy = ['bias_with', 'h4_agree', 'd_agree', 'room_big', 'sess:ny_am', 'dir:buy'];
ok(Learn.adjust(L, asiaSell).extra === 0, 'fresh: no adjustment');

// 2. one real loss = small nudge only (no overreaction)
Learn.record(L, asiaSell, false, 'real', 1);
ok(Learn.adjust(L, asiaSell).extra <= 1, 'one loss: at most +1');
ok(!Learn.adjust(L, asiaSell).block, 'one loss: never blocks');

// 3. three real losses in a row = big nudge
Learn.record(L, asiaSell, false, 'real', 2); Learn.record(L, asiaSell, false, 'real', 3);
const a3 = Learn.adjust(L, asiaSell);
ok(a3.extra >= 2, `3 losses: big nudge (got +${a3.extra})`);
ok(!a3.block, '3 real losses alone do not block (needs practice-trade proof)');

// 4. practice trades confirming it's bad → much pickier, but v24 never blocks the day's trade
for (let i = 0; i < 9; i++) Learn.record(L, asiaSell, i === 0, 'shadow', 10 + i);
const a4 = Learn.adjust(L, asiaSell);
ok(!a4.block && a4.extra >= 3 && /much pickier/.test(a4.why), `confirmed by practice trades: much pickier, not blocked (+${a4.extra})`);

// 5. winners make it a bit more confident, but never by more than 1
const G = Learn.fresh();
for (let i = 0; i < 6; i++) Learn.record(G, goodBuy, true, 'real', i);
const ag = Learn.adjust(G, goodBuy);
ok(ag.extra === -1, `winners: bar lowered by exactly 1 (got ${ag.extra})`);

// 6. recency: old losses fade after newer wins
const R = Learn.fresh();
for (let i = 0; i < 4; i++) Learn.record(R, ['room_tight'], false, 'real', i);
const before = Learn.edge(R.tags.room_tight);
for (let i = 0; i < 6; i++) Learn.record(R, ['room_tight'], true, 'real', 10 + i);
ok(Learn.edge(R.tags.room_tight) > 0 && before < 0, 'recent wins outweigh older losses');

// 7. practice trade resolves on candles (stop assumed when both touched)
const S = Learn.fresh();
Learn.addShadow(S, { day: '2026-11-20', at: 0, dir: 1, tags: ['x'], entry: 100, sl: 98, tp: 104 });
ok(!Learn.addShadow(S, { day: '2026-11-20', at: 60e3, dir: 1, tags: ['x'], entry: 100, sl: 98, tp: 104 }), 'one practice trade per direction per hour');
Learn.resolveShadows(S, [{ t: 300e3, bh: 101, bl: 99, ah: 101, al: 99 }, { t: 600e3, bh: 104.5, bl: 100, ah: 104.6, al: 100 }], 900e3, () => 1e12);
ok(S.shadows.length === 0 && S.tags.x.sw === 1, 'practice win recorded');

// 8. loss reviews
const rv = Learn.review({ entry: 100, sl: 98, tp: 104, dir: 1, best: 102.5, reason: 'stop', tags: ['h4_against', 'sess:asia'] });
ok(rv.reasons.some((r) => /bigger trend/.test(r)) && rv.reasons.some((r) => /working, then reversed/.test(r)) && rv.pending, 'loss review finds reasons');
ok(Learn.lateCheck({ dir: 1, tp: 104, closedAt: 0 }, [{ t: 3600e3, bh: 104.2, al: 103 }]), 'stop-too-tight check');

// 9. tags from the real score factors
const tags = Learn.tagsFrom([{ pts: 2, html: '1H bias is bullish — with you' }, { pts: 1, html: '4H trend agrees' }, { pts: -1, html: 'Daily trend is bearish' }, { pts: 1, html: '12.00 of room to PDH (4100.00)' }], 1, 9 * 60);
ok(['bias_with', 'h4_agree', 'd_against', 'room_big', 'sess:ny_am', 'dir:buy'].every((t) => tags.includes(t)), 'tags: ' + tags.join(','));

// ---- v24: VWAP playbook ----
global.Playbook = require('../public/vwap.js');
const P = Learn.fresh(); Playbook.ensure(P);
ok(Playbook.ranked(P)[0] === 'break1', 'playbook starts with the band-1 breakout as #1');
// a few losses don't knock the leader off (no chasing streaks)
for (let i = 0; i < 3; i++) Playbook.learn(P, 'break1', 'london', -1, 'shadow', i);
for (let i = 0; i < 3; i++) Playbook.learn(P, 'fade3', 'london', 1.5, 'shadow', i);
ok(Playbook.ranked(P)[0] === 'break1', 'a short streak does not switch strategies');
// a long, clear gap does
for (let i = 0; i < 40; i++) { Playbook.learn(P, 'break1', 'london', -1, 'shadow', i); Playbook.learn(P, 'fade3', 'london', 1.5, 'shadow', i); }
ok(Playbook.ranked(P)[0] === 'fade3', 'a long clear gap hands the trade to the better strategy');
// practice trades on a strategy feed its score in R
const Q = Learn.fresh(); Playbook.ensure(Q);
const s0 = Playbook.scoreOf(Q.strats.pull);
Learn.addShadow(Q, { day: '2026-12-03', at: 0, strat: 'pull', sess: 'ny_am', dir: 1, tags: [], entry: 100, sl: 98, tp: 104 });
Learn.resolveShadows(Q, [{ t: 300e3, bh: 104.5, bl: 99, ah: 104.7, al: 99.2, bc: 104, ac: 104.2 }], 600e3, () => 9e12);
ok(Playbook.scoreOf(Q.strats.pull) > s0 && Q.strats.pull.w === 1, 'a practice win raises that strategy score');
// a 15m candle closing above band 1 gives a breakout buy; the day always ends with a trade (last call)
const NYt = (h, m) => Date.UTC(2026, 11, 2, h + 5, m); // Wed 2 Dec 2026, NY = UTC-5
const bars = []; let px = 4000;
for (let t = Date.UTC(2026, 11, 1, 23, 0); t < NYt(9, 0); t += 900e3) { const o = px; px += Math.sin(t / 3e6) * 0.5; bars.push({ t, v: 100, complete: true, bo: o, bh: Math.max(o, px) + 0.6, bl: Math.min(o, px) - 0.6, bc: px, ao: o + 0.3, ah: Math.max(o, px) + 0.9, al: Math.min(o, px) - 0.3, ac: px + 0.3 }); }
const lv = Playbook.levels(bars);
const t9 = NYt(9, 0); const o = px; px = lv.u1 + 3;
bars.push({ t: t9, v: 300, complete: true, bo: o, bh: px + 0.5, bl: o - 0.2, bc: px, ao: o + 0.3, ah: px + 0.8, al: o + 0.1, ac: px + 0.3 });
const sig = Playbook.signals(bars, { bid: px, ask: px + 0.3 }, t9 + 16 * 60e3);
ok(sig.some((x) => x.strat === 'break1' && x.dir === 1 && x.sl < lv.vwap && x.tp > px), 'band-1 breakout buy fires with stop past VWAP');
const Z = Learn.fresh(); Playbook.ensure(Z);
ok(!Playbook.decide(Z, [], NYt(10, 0), { bars, price: { bid: px, ask: px + 0.3 } }).take, 'no forced trade in the morning');
const lc = Playbook.decide(Z, [], NYt(14, 35), { bars, price: { bid: px, ask: px + 0.3 } });
ok(lc.take && lc.take.strat === 'lastcall', '2:30 PM last call guarantees a trade');
ok(!Playbook.decide(Z, [], NYt(16, 5), { bars, price: { bid: px, ask: px + 0.3 } }).take, 'nothing after 4 PM');

console.log(`${pass}/${pass + fail} learning checks passed`);
if (fail) process.exitCode = 1;
