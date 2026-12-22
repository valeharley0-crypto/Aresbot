'use strict';
/** CONFIRMATION HTF (M15 / M30 / H1, bougies FERMÉES). Une seule suffit. La plus récente donne le sens ; BUY et SELL sur la même clôture = aucun trade.
 *  Elle reste valable jusqu'à la suivante. Ne touche pas à la stratégie M5 → M1. */
const E = require('./scalp-engine');
const H1 = 3600000, M30 = 1800000;
function events(b, size, tf, full) {
  const ev = [], H = [], L = [], Z = [], K = 3; let atr = 0;
  const body = x => Math.abs(x.c - x.o), rng = x => x.h - x.l || 1e-9, up = x => x.c > x.o, dn = x => x.c < x.o;
  for (let i = 0; i < b.length; i++) {
    const x = b[i], p = b[i - 1], q = b[i - 2];
    atr = atr ? (atr * 13 + rng(x)) / 14 : rng(x);
    const tol = atr * 0.15, add = (dir, name) => ev.push({ t: x.t + size, dir, name, tf });
    const c = i - K;
    if (c >= K) {
      let h = true, l = true;
      for (let k = 1; k <= K; k++) { if (!(b[c].h > b[c - k].h && b[c].h >= b[c + k].h)) h = false; if (!(b[c].l < b[c - k].l && b[c].l <= b[c + k].l)) l = false; }
      if (h) H.push({ i: c, p: b[c].h }); if (l) L.push({ i: c, p: b[c].l });
    }
    if (!q) continue;
    // SNR (H1 seulement) : rebond ou cassure des 4 derniers niveaux
    if (!full) for (const s of L.slice(-4)) {
      if (x.l <= s.p + tol && x.c > s.p + tol && up(x) && p.c > s.p) add(1, 'SNR rebond support');
      if (p.c >= s.p && x.c < s.p - tol) add(-1, 'SNR cassure support');
    }
    if (!full) for (const r of H.slice(-4)) {
      if (x.h >= r.p - tol && x.c < r.p - tol && dn(x) && p.c < r.p) add(-1, 'SNR rejet résistance');
      if (p.c <= r.p && x.c > r.p + tol) add(1, 'SNR cassure résistance');
    }
    if (!full) continue;   // H1 : SNR seulement ; M15 / M30 : price action, S&D, trendline
    // PRICE ACTION « claire » (bougie fermée)
    const avg = b.slice(Math.max(0, i - 14), i).reduce((a, y) => a + rng(y), 0) / Math.min(i, 14);
    const lo3 = Math.min(x.l, p.l, q.l), hi3 = Math.max(x.h, p.h, q.h), near = atr * 0.5;
    const spot = d => d > 0
      ? L.slice(-4).some(v => Math.abs(lo3 - v.p) <= near) || Z.some(z => z.dir > 0 && lo3 <= z.hi && lo3 >= z.lo - near)
      : H.slice(-4).some(v => Math.abs(hi3 - v.p) <= near) || Z.some(z => z.dir < 0 && hi3 >= z.lo && hi3 <= z.hi + near);
    const pa = (dir, name) => { if (rng(x) > avg && spot(dir)) add(dir, name); };
    const lw = Math.min(x.o, x.c) - x.l, uw = x.h - Math.max(x.o, x.c);
    if (up(x) && dn(p) && x.c >= p.o && x.o <= p.c && body(x) > body(p)) pa(1, 'Engulfing');
    if (dn(x) && up(p) && x.c <= p.o && x.o >= p.c && body(x) > body(p)) pa(-1, 'Engulfing');
    if (rng(x) > atr * 0.8 && lw >= rng(x) * 0.6) pa(1, 'Pin bar');
    if (rng(x) > atr * 0.8 && uw >= rng(x) * 0.6) pa(-1, 'Pin bar');
    if (body(x) >= rng(x) * 0.85 && rng(x) > atr * 1.2) pa(up(x) ? 1 : -1, 'Marubozu');
    if (dn(q) && body(q) > atr * 0.6 && body(p) < body(q) * 0.4 && up(x) && x.c > (q.o + q.c) / 2) pa(1, 'Morning star');
    if (up(q) && body(q) > atr * 0.6 && body(p) < body(q) * 0.4 && dn(x) && x.c < (q.o + q.c) / 2) pa(-1, 'Evening star');
    if (p.h < q.h && p.l > q.l) { if (x.c > q.h) pa(1, 'Inside bar'); if (x.c < q.l) pa(-1, 'Inside bar'); }
    const h2 = H.slice(-2), l2 = L.slice(-2);
    if (l2.length === 2 && Math.abs(l2[0].p - l2[1].p) <= atr * 0.3) { const neck = Math.max(...b.slice(l2[0].i, l2[1].i + 1).map(y => y.h)); if (p.c <= neck && x.c > neck) pa(1, 'Double bottom'); }
    if (h2.length === 2 && Math.abs(h2[0].p - h2[1].p) <= atr * 0.3) { const neck = Math.min(...b.slice(h2[0].i, h2[1].i + 1).map(y => y.l)); if (p.c >= neck && x.c < neck) pa(-1, 'Double top'); }
    // S&D : retour dans la zone (base avant une impulsion) puis clôture dehors
    for (let z = Z.length - 1; z >= 0; z--) {
      const s = Z[z];
      if (s.dir > 0 ? x.c < s.lo : x.c > s.hi) { Z.splice(z, 1); continue; }
      if (s.dir > 0 ? (x.l <= s.hi && x.c > s.hi && up(x)) : (x.h >= s.lo && x.c < s.lo && dn(x))) add(s.dir, s.dir > 0 ? 'Demand zone' : 'Supply zone');
    }
    if (body(x) > atr * 1.5 && body(p) < atr * 0.7) Z.push({ dir: up(x) ? 1 : -1, lo: p.l, hi: p.h });
    // TRENDLINE : 2 derniers creux montants / 2 derniers sommets descendants
    const line = (a, n) => a.p + (n.p - a.p) * (i - a.i) / (n.i - a.i);
    if (l2.length === 2 && l2[1].p > l2[0].p) { const v = line(l2[0], l2[1]); if (x.l <= v + tol && x.c > v && up(x)) add(1, 'Trendline rebond'); if (p.c >= v && x.c < v - tol) add(-1, 'Trendline cassée'); }
    if (h2.length === 2 && h2[1].p < h2[0].p) { const v = line(h2[0], h2[1]); if (x.h >= v - tol && x.c < v && dn(x)) add(-1, 'Trendline rejet'); if (p.c <= v && x.c > v + tol) add(1, 'Trendline cassée'); }
  }
  return ev;
}
/** { dir: 1 | -1 | 0 (conflit), name, tf, t } ou null */
function confirm(m1, now) {
  const all = events(E.agg(m1, E.M15, now), E.M15, 'M15', true).concat(events(E.agg(m1, M30, now), M30, 'M30', true), events(E.agg(m1, H1, now), H1, 'H1', false));
  if (!all.length) return null;
  const t = Math.max(...all.map(e => e.t)), last = all.filter(e => e.t === t), dirs = new Set(last.map(e => e.dir));
  const uniq = k => Array.from(new Set(last.map(e => e[k])));
  return { t, dir: dirs.size === 1 ? last[0].dir : 0, name: uniq('name').join(' + '), tf: uniq('tf').join(' + ') };
}
module.exports = { confirm, events };
