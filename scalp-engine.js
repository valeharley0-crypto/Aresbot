'use strict';
/**
 * SCALP M5 → M1 — moteur de stratégie (fonctions pures, bougies FERMÉES uniquement, aucun repaint). Aucun filtre.
 *
 *  STRUCTURE M5 : High/Low MAJEURS les plus proches ; cassure = clôture M5 au-delà (pas la mèche). Sessions London 07–11 · New York 12:30–16 (UTC) · 2 trades/jour · après un trade (TP ou SL) pause 30 min · après 2 SL dans la journée stop jusqu'à demain.
 *  M5 : High / Low MAJEURS (mode MAJOR : Low = pivot le plus bas du leg · High = pivot le plus haut après ce Low) ; CASSURE = une bougie M5 CLÔTURE au-delà. OB M5 = dernière bougie opposée avant l'impulsion.
 *  La ZONE décide — un seul chemin par setup, jamais les deux à la fois :
 *   - OB M5 TOUCHÉ     → REVERSAL seulement : en M1, confirmation (cassure de structure M1) + OB M1 dans l'OB M5 → ordre LIMIT sur l'OB M1.
 *                        SL = extrême de l'impulsion M1.
 *   - OB M5 NON TOUCHÉ → CONTINUATION seulement : une CLÔTURE M1 casse le High M1 (buy) / Low M1 (sell) formé après la cassure M5 → marché.
 *                        SL = dernier swing M1 opposé.
 *  GESTION : 2 POSITIONS (pas de clôture partielle), même entrée, même SL, risque 1 % CHACUNE :
 *            Position 1 → TP1 = la moitié du TP2 (RR 3 → TP1 1:1.5 · RR 2 → TP1 1:1) · Position 2 → TP2 (RR).
 *            Dès que le prix touche TP1 : BE (SL à l'entrée) sur la position 2.   TP1 + BE = trade GAGNANT.
 *  SL min/max en pips (Gold : 1 pip = 0,10 $). 2 trades max par jour.
 */
const M1 = 60000, M5 = 300000;
const PAIR_MATCH = { XAUUSD: /^(XAUUSD|GOLD|XAU)/, EURUSD: /^EURUSD/ };
const DEF = { structure: 'MAJOR', cooldownMin: 30, rr: 3, entryAt: 'PROX', slMinPips: 50, slMaxPips: 100, maxAgeH: 4, expireMin: 120, maxPerDay: 2, k5: 2, k1: 2 };

function pairSpec(sym) {   // pip, buffer SL, spread (unités de prix)
  if (/XAU|GOLD/i.test(sym)) return { pip: 0.1, buf: 0.3, spread: 0.25 };
  if (/JPY/i.test(sym)) return { pip: 0.01, buf: 0.03, spread: 0.008 };
  return { pip: 0.0001, buf: 0.0003, spread: 0.00008 };
}
const r3 = x => Math.round(x * 1000) / 1000;
const lowerIdx = (arr, t) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < t) lo = m + 1; else hi = m; } return lo; };
const upperIdx = (arr, t, key) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if ((key ? arr[m][key] : arr[m]) <= t) lo = m + 1; else hi = m; } return lo; };

/** SESSIONS (heure UTC) : London 07:00–11:00 · New York 12:30–16:00, lundi–vendredi. Hors session = aucun nouveau trade. */
const SESSIONS = [
  { name: 'LONDON', from: 7 * 60, to: 11 * 60 },
  { name: 'NEW YORK', from: 12 * 60 + 30, to: 16 * 60 }
];
function sessionAt(T) {
  const d = new Date(T), dow = d.getUTCDay(); if (dow === 0 || dow === 6) return null;
  const m = d.getUTCHours() * 60 + d.getUTCMinutes(), day0 = Math.floor(T / 86400000) * 86400000;
  for (const s of SESSIONS) if (m >= s.from && m < s.to) return { name: s.name, endT: day0 + s.to * 60000 };
  return null;
}

/** agrège des bougies (ex. M1 → M5) ; ne garde que les bougies COMPLÈTES */
function agg(bars, size, now) {
  const out = []; let cur = null;
  for (const b of bars) {
    const k = Math.floor(b.t / size) * size;
    if (!cur || cur.t !== k) { cur = { t: k, o: b.o, h: b.h, l: b.l, c: b.c }; out.push(cur); }
    else { if (b.h > cur.h) cur.h = b.h; if (b.l < cur.l) cur.l = b.l; cur.c = b.c; }
  }
  return out.filter(x => x.t + size <= (now == null ? Infinity : now));
}

/** dernier swing high / low (fractal k) + cassures par CLÔTURE (causal : n'utilise que le passé) */
function structure(bars, k, size) {
  const ev = []; let hi = null, lo = null;
  for (let j = 0; j < bars.length; j++) {
    const c = j - k;
    if (c >= k) {
      let isH = true, isL = true;
      for (let q = 1; q <= k; q++) {
        if (!(bars[c].h > bars[c - q].h && bars[c].h > bars[c + q].h)) isH = false;
        if (!(bars[c].l < bars[c - q].l && bars[c].l < bars[c + q].l)) isL = false;
      }
      if (isH) hi = { i: c, p: bars[c].h };
      if (isL) lo = { i: c, p: bars[c].l };
    }
    const b = bars[j];
    if (hi && b.c > hi.p) { ev.push({ i: j, dir: 1, level: hi.p, sh: hi.i, t: b.t + size }); hi = null; }
    else if (lo && b.c < lo.p) { ev.push({ i: j, dir: -1, level: lo.p, sh: lo.i, t: b.t + size }); lo = null; }
  }
  return { events: ev };
}

/** M5 : High / Low MAJEURS, le plus PROCHE du prix (aucune limite de temps).
 *  Low majeur = pivot le plus bas du leg ; les High candidats = pivots formés APRÈS ce Low. Un nouveau Low plus bas remplace le Low et efface les High.
 *  (symétrique : High majeur = pivot le plus haut ; Low candidats = pivots formés APRÈS ce High.)
 *  Niveau retenu = le candidat le plus proche du prix (High le plus bas au-dessus du prix · Low le plus haut sous le prix), pas un swing lointain.
 *  CASSURE = une bougie M5 qui CLÔTURE au-delà du niveau (la mèche seule ne compte pas). Causal : n'utilise que le passé. Même format d'événements que structure(). */
function structureMajor(bars, k, size) {
  const ev = []; let recHi = null, recLo = null, listH = [], listL = [];
  for (let j = 0; j < bars.length; j++) {
    const c = j - k;
    if (c >= k) {
      let isH = true, isL = true;
      for (let q = 1; q <= k; q++) {
        if (!(bars[c].h > bars[c - q].h && bars[c].h > bars[c + q].h)) isH = false;
        if (!(bars[c].l < bars[c - q].l && bars[c].l < bars[c + q].l)) isL = false;
      }
      if (isL) {
        const pv = { i: c, p: bars[c].l };
        if (!recLo || pv.p < recLo.p) { recLo = pv; listH = []; }            // nouveau Low majeur : les High sont recalculés après lui
        if (recHi) listL.push(pv);                                             // Low formé après le High majeur
      }
      if (isH) {
        const pv = { i: c, p: bars[c].h };
        if (!recHi || pv.p > recHi.p) { recHi = pv; listL = []; }            // nouveau High majeur : les Low sont recalculés après lui
        if (recLo) listH.push(pv);                                             // High formé après le Low majeur
      }
    }
    const b = bars[j]; let hi = null, lo = null;
    for (const x of listH) if (!hi || x.p < hi.p) hi = x;                      // High le plus proche (le plus bas)
    for (const x of listL) if (!lo || x.p > lo.p) lo = x;                      // Low le plus proche (le plus haut)
    if (hi && b.c > hi.p) { ev.push({ i: j, dir: 1, level: hi.p, sh: hi.i, t: b.t + size }); listH = []; recHi = null; }          // clôture > High
    else if (lo && b.c < lo.p) { ev.push({ i: j, dir: -1, level: lo.p, sh: lo.i, t: b.t + size }); listL = []; recLo = null; }   // clôture < Low
  }
  return { events: ev };
}

/** jambe d'impulsion d'une cassure : extrême du retour (s) + OB = dernière bougie opposée avant ce point */
function legOf(bars, ev) {
  const up = ev.dir === 1; let s = -1;
  for (let q = ev.sh + 1; q <= ev.i; q++) { if (s < 0 || (up ? bars[q].l < bars[s].l : bars[q].h > bars[s].h)) s = q; }
  if (s < 0) return null;
  let ob = bars[s];
  for (let q = s; q >= Math.max(0, s - 3); q--) { if (up ? bars[q].c < bars[q].o : bars[q].c > bars[q].o) { ob = bars[q]; break; } }
  return { s, ext: up ? bars[s].l : bars[s].h, ob: { t: ob.t, l: ob.l, h: ob.h } };
}

/** préparation (calculée UNE fois ; utilisée par le live ET par le backtest) */
function prep(sym, m5, m1, o) {
  const c = Object.assign({}, DEF, o), s5 = structureMajor(m5, c.k5, M5), s1 = structure(m1, c.k1, M1), m1t = m1.map(b => b.t), ev5 = [];
  for (const e of s5.events) {
    const leg = legOf(m5, e); if (!leg) continue;
    const up = e.dir === 1, z = { t: e.t, i: e.i, dir: e.dir, level: e.level, lo: leg.ob.l, hi: leg.ob.h, ext: leg.ext, tTouch: Infinity }, lim = e.t + c.maxAgeH * 3600000;
    for (let q = lowerIdx(m1t, e.t); q < m1.length && m1[q].t < lim; q++) {          // contact avec l'OB M5 (bougies M1)
      const b = m1[q]; if (up ? b.l <= z.hi : b.h >= z.lo) { z.tTouch = b.t + M1; break; }
    }
    ev5.push(z);
  }
  const evAt1 = new Map(); s1.events.forEach(e => evAt1.set(e.i, e));
  return { sym, m5, m1, m1t, ev5, evAt1, spec: pairSpec(sym), cfg: c };
}

/** plan : SL min/max en pips ; TP1 = RR/2 (position 1 : RR 3 → 1.5R, RR 2 → 1R) ; TP2 = RR (position 2) ; cancelPx = 50 % du chemin vers TP2 (sert seulement à retirer un ordre limit non rempli, comme avant) */
function mkPlan(P, c, type, dir, entry, extreme, id, z) {
  const sp = P.spec, min = c.slMinPips * sp.pip, max = c.slMaxPips * sp.pip, S = dir > 0;
  let slDist = Math.max(0, S ? entry - (extreme - sp.buf) : (extreme + sp.buf) - entry);
  if (slDist > max) return { skip: 'SL trop grand (' + r3(slDist / sp.pip) + ' pips > ' + c.slMaxPips + ')' };
  if (slDist < min) slDist = min;
  const tpDist = slDist * c.rr, tp1Dist = tpDist / 2, cancelDist = tpDist * 0.5;
  return { id, type, dir, entry, sl: S ? entry - slDist : entry + slDist, tp1: S ? entry + tp1Dist : entry - tp1Dist, tp: S ? entry + tpDist : entry - tpDist, cancelPx: S ? entry + cancelDist : entry - cancelDist, slDist, tp1Dist, tpDist, rr: c.rr, bosT: z.t, obLo: z.lo, obHi: z.hi };
}

/** évalue UNE cassure M5 à la clôture de la bougie M1 j : zone non touchée → continuation seulement ; zone touchée → reversal seulement */
function evalCand(P, c, j, z, T, price, e1) {
  const m1 = P.m1, up = z.dir === 1, dn = up ? 'BUY' : 'SELL', f = x => x.toFixed(x > 100 ? 2 : 5), touched = z.tTouch <= T, zt = dn + ' · OB M5 ' + f(z.lo) + ' – ' + f(z.hi);
  const r = { plan: null, reason: 'aucun setup', setup: { id: 'S' + (up ? 'B' : 'S') + z.t, dir: z.dir, bosT: z.t, level: z.level, ob5: { lo: z.lo, hi: z.hi }, touched }, stage: null };
  if (!touched) {
    r.stage = { n: 1, label: 'CASSURE M5 CONFIRMÉE · OB M5 NON TOUCHÉ', detail: zt + ' · attente du retour (reversal) ou d’un High/Low M1 cassé (continuation)' };
    if (e1 && e1.dir === z.dir && m1[e1.sh].t >= z.t && (up ? price > z.level : price < z.level)) {
      const q0 = lowerIdx(P.m1t, z.t); let ext = null;
      for (let q = j - 2; q >= q0 + 2 && ext == null; q--) {     // dernier swing M1 opposé (fractal 2) confirmé après la cassure M5
        if (up ? (m1[q].l < m1[q - 1].l && m1[q].l < m1[q - 2].l && m1[q].l < m1[q + 1].l && m1[q].l < m1[q + 2].l) : (m1[q].h > m1[q - 1].h && m1[q].h > m1[q - 2].h && m1[q].h > m1[q + 1].h && m1[q].h > m1[q + 2].h)) ext = up ? m1[q].l : m1[q].h;
      }
      if (ext == null) { ext = up ? Infinity : -Infinity; for (let q = q0; q <= j; q++) ext = up ? Math.min(ext, m1[q].l) : Math.max(ext, m1[q].h); }
      const plan = mkPlan(P, c, 'CONTINUATION', z.dir, price, ext, r.setup.id + '-C', z);
      if (plan.skip) r.reason = plan.skip; else { r.plan = plan; r.reason = 'setup CONTINUATION'; r.stage = { n: 3, label: 'CONTINUATION CONFIRMÉE · ENTRÉE MARCHÉ', detail: zt }; }
    }
  } else {
    r.stage = { n: 2, label: 'OB M5 TOUCHÉ · ATTENTE OB M1 (confirmation M1)', detail: zt };
    if (e1 && e1.dir === z.dir && e1.t >= z.tTouch) {
      const leg = legOf(m1, e1);
      if (leg && m1[leg.s].t >= z.t && (up ? leg.ext <= z.hi : leg.ext >= z.lo) && leg.ob.l <= z.hi && leg.ob.h >= z.lo) {
        const entry = c.entryAt === 'MID' ? (leg.ob.l + leg.ob.h) / 2 : (up ? leg.ob.h : leg.ob.l);
        if (up ? price > entry : price < entry) {
          const plan = mkPlan(P, c, 'REVERSAL', z.dir, entry, up ? Math.min(leg.ext, leg.ob.l) : Math.max(leg.ext, leg.ob.h), r.setup.id + '-R' + e1.t, z);
          if (plan.skip) r.reason = plan.skip; else { plan.ob1 = { lo: leg.ob.l, hi: leg.ob.h }; r.plan = plan; r.reason = 'setup REVERSAL'; r.stage = { n: 3, label: 'OB M1 CONFIRMÉ · ORDRE LIMIT', detail: zt }; }
        }
      }
    }
  }
  return r;
}

/** décision à la clôture de la bougie M1 d'indice j : cassures M5 récentes (la plus récente d'abord) ; chacune suit SON chemin selon sa zone */
function decide(P, j, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, b = m1[j], T = b.t + M1, price = b.c;
  const out = { price, plan: null, setup: null, reason: 'aucun setup', stage: { n: 0, label: 'EN ATTENTE D’UNE CASSURE M5', detail: '' } };
  const n = upperIdx(P.ev5, T, 't'), e1 = P.evAt1.get(j); let best = null;
  const dir0 = n > 0 ? P.ev5[n - 1].dir : 0;   // sens de la dernière cassure M5 : les zones de sens opposé sont ignorées (pas de zone BUY et SELL en même temps)
  for (let q = n - 1, cnt = 0; q >= 0 && cnt < 4; q--, cnt++) {
    const z = P.ev5[q]; if (T - z.t > c.maxAgeH * 3600000) break;
    if (z.dir !== dir0) continue;
    const r = evalCand(P, c, j, z, T, price, e1);
    if (r.plan) { best = r; break; }
    if (!best || r.stage.n > best.stage.n) best = r;
  }
  if (!best) return out;
  out.plan = best.plan; out.setup = best.setup; out.reason = best.reason; out.stage = best.stage;
  return out;
}

/* vie d'un setup sur les bougies M1 (backtest) — 2 positions (TP1 / TP2), SL prioritaire dans une même bougie.
 * R = unité de risque d'UNE position (1 %) :  SL = −2 · TP1 puis BE = +r1 (RR de TP1 = RR/2 : RR 3 → +1.5) · TP1 puis TP2 = +r1 + RR (RR 3 → +4.5) */
function runOrder(plan, m1, i0, o) {
  const S = plan.dir > 0, r1 = plan.tp1Dist / plan.slDist; let filled = false, tp1 = false, fillIdx = -1;
  const fin = (res, R, i) => ({ filled: true, res, R: R - 2 * (o.spread || 0) / plan.slDist, fillIdx, endIdx: i }), slHit = b => S ? b.l <= plan.sl : b.h >= plan.sl, enHit = b => S ? b.l <= plan.entry : b.h >= plan.entry, tp1Hit = b => S ? b.h >= plan.tp1 : b.l <= plan.tp1, farHit = b => S ? b.h >= plan.cancelPx : b.l <= plan.cancelPx, tpHit = b => S ? b.h >= plan.tp : b.l <= plan.tp;
  for (let i = i0; i < m1.length; i++) {
    const b = m1[i];
    if (!filled) {
      if (o.market) { filled = true; fillIdx = i; }
      else {
        const touch = enHit(b);
        if (!touch && farHit(b)) return { filled: false, cancel: 'loin', endIdx: i };
                if (!touch && i - i0 > o.expire) return { filled: false, cancel: 'expiré', endIdx: i };
        if (touch) { filled = true; fillIdx = i; }
      }
      if (!filled) continue;
      if (slHit(b)) return fin('SL', -2, i);
      continue;
    }
    if (!tp1) {
      if (slHit(b)) return fin('SL', -2, i);
      if (tp1Hit(b)) {
        tp1 = true;                                   // TP1 touché : position 1 gagnante, BE sur la position 2
        if (enHit(b)) return fin('BE', r1, i);   // même bougie : cas défavorable (retour à l'entrée)
        if (tpHit(b)) return fin('TP', r1 + plan.rr, i);
      }
      continue;
    }
    if (enHit(b)) return fin('BE', r1, i);
    if (tpHit(b)) return fin('TP', r1 + plan.rr, i);
  }
  return { filled, open: true, endIdx: m1.length - 1, fillIdx };
}

/* backtest chronologique : 1 setup à la fois · sessions London/NY uniquement · max 2 trades/jour
 * après un trade (TP ou SL) : pause cooldownMin minutes · après 2 SL dans la journée : plus de trade jusqu'au lendemain (UTC) */
function backtest(P, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, trades = [], used = new Set(), perDay = {}, slDay = {}; let coolUntil = 0;
  const from = o.from || 0, to = o.to || Infinity, spread = o.spread != null ? o.spread : P.spec.spread, iso = t => new Date(t).toISOString().slice(0, 10);
  for (let j = 0; j < m1.length; j++) {
    const b = m1[j], T = b.t + M1; if (b.t < from) continue; if (T > to) break;
    if (!P.evAt1.has(j)) continue;
    const day = iso(T), ss = sessionAt(T);
    if (!ss || (slDay[day] || 0) >= 2 || T < coolUntil || (perDay[day] || 0) >= c.maxPerDay || ss.endT - T < 120000) continue;
    const plan = decide(P, j, c).plan; if (!plan || used.has(plan.id)) continue;
    used.add(plan.id);
    const expire = Math.min(c.expireMin, Math.floor((ss.endT - T) / 60000));   // l'ordre limit est retiré à la fin de la session
    const r = runOrder(plan, m1, j + 1, { market: plan.type === 'CONTINUATION', expire, spread });
    if (r.filled) {
      if (r.res) {
        perDay[day] = (perDay[day] || 0) + 1; trades.push({ t: m1[r.fillIdx].t, type: plan.type, dir: plan.dir, res: r.res, R: r3(r.R), rr: plan.rr, slDist: plan.slDist });
        if (r.res === 'SL') { const dk = iso(m1[r.endIdx].t); slDay[dk] = (slDay[dk] || 0) + 1; }
        coolUntil = m1[r.endIdx].t + M1 + c.cooldownMin * 60000;   // pause après TP comme après SL
      }
      if (r.open) break; j = r.endIdx; continue;
    }
    j = r.endIdx;
  }
  return trades;
}

/** P/L en $ : lot automatique = risque % du capital / SL, pour CHAQUE position (2 positions = 2 × le risque) ; lot minimal du broker si trop petit */
function pnlOf(trades, sim) {
  const risk$ = sim.capital * sim.riskPct / 100;
  for (const t of trades) {
    const per = t.slDist * sim.perLotPerPrice; if (!(per > 0)) continue;
    let leg = Math.floor(risk$ / per / sim.lotStep + 1e-9) * sim.lotStep; leg = Math.min(sim.maxLot, Math.max(sim.minLot, leg));
    t.pnl = r3(t.R * leg * per);
  }
}
/** TP1 + BE = trade gagnant (winBe). TP = TP1 puis TP2 ; BE = TP1 puis retour à l'entrée ; SL = stoppé avant TP1. */
function statsOf(tr, weeks) {
  const n = tr.length, c = r => tr.filter(x => x.res === r).length, tp = c('TP'), be = c('BE'), sl = c('SL'), R = tr.reduce((a, x) => a + x.R, 0), pnl = tr.reduce((a, x) => a + (x.pnl || 0), 0), pc = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;
  const byType = t => { const a = tr.filter(x => x.type === t), w = a.filter(x => x.res === 'TP').length, bb = a.filter(x => x.res === 'BE').length; return { trades: a.length, tp: w, be: bb, sl: a.filter(x => x.res === 'SL').length, winBe: pc(w + bb, a.length), rTotal: r3(a.reduce((q, x) => q + x.R, 0)), pnl: r3(a.reduce((q, x) => q + (x.pnl || 0), 0)) }; };
  return { trades: n, tp, be, sl, winBe: pc(tp + be, n), winTp: pc(tp, n), rTotal: r3(R), pnl: r3(pnl), perWeek: weeks > 0 ? Math.round(n / weeks * 10) / 10 : 0, reversal: byType('REVERSAL'), continuation: byType('CONTINUATION') };
}

module.exports = { M1, M5, PAIR_MATCH, DEF, SESSIONS, sessionAt, pairSpec, agg, structure, structureMajor, legOf, prep, decide, runOrder, backtest, statsOf, pnlOf, mkPlan };
