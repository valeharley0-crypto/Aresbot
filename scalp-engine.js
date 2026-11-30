'use strict';
/**
 * SCALP M5 → M1 — moteur de stratégie (fonctions pures, bougies FERMÉES uniquement, aucun repaint).
 *
 *  M5 : swing high / swing low MAJEURS. CASSURE = une bougie M5 CLÔTURE au-delà du vrai swing high (BUY) / swing low (SELL).
 *       OB M5 = dernière bougie opposée avant l'impulsion (buy : baissière / sell : haussière).
 *       Le setup reste valable tant que le swing majeur d'origine n'est pas cassé (une clôture M5 sous l'OB ne l'annule pas).
 *
 *  UNE seule règle, décidée par la ZONE (aucun réglage) :
 *   - OB M5 TOUCHÉ  → REVERSAL : on passe en M1, confirmation M1 (cassure de structure M1), OB M1 dans l'OB M5,
 *                     ordre LIMIT au bord de l'OB M1. SL = extrême de l'impulsion M1 (plus bas en buy / plus haut en sell).
 *   - OB M5 NON TOUCHÉ → CONTINUATION : une CLÔTURE M1 casse le High M1 (buy) / Low M1 (sell) formé après la cassure M5
 *                     → entrée marché. SL = dernier swing M1 opposé (plus bas / plus haut de la consolidation).
 *  SL min/max en pips (Gold : 1 pip = 0,10 $). TP = RR fixe (1:3). 3 trades max par jour.
 */
const M1 = 60000, M5 = 300000;
const PAIR_MATCH = { XAUUSD: /^(XAUUSD|GOLD|XAU)/, EURUSD: /^EURUSD/ };
const DEF = { mode: 'ALL', rr: 3, entryAt: 'PROX', session: false, slMinPips: 50, slMaxPips: 100, beRatio: 0, maxAgeH: 4, expireMin: 120, maxPerDay: 3, k5: 2, k1: 2 };

function pairSpec(sym) {   // pip, buffer SL, spread (unités de prix)
  if (/XAU|GOLD/i.test(sym)) return { pip: 0.1, buf: 0.3, spread: 0.25 };
  if (/JPY/i.test(sym)) return { pip: 0.01, buf: 0.03, spread: 0.008 };
  return { pip: 0.0001, buf: 0.0003, spread: 0.00008 };
}
const r3 = x => Math.round(x * 1000) / 1000;
const lowerIdx = (arr, t) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < t) lo = m + 1; else hi = m; } return lo; };
const upperIdx = (arr, t, key) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if ((key ? arr[m][key] : arr[m]) <= t) lo = m + 1; else hi = m; } return lo; };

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

/** swings (fractal k) + cassures par CLÔTURE (causal : n'utilise que le passé).
 *  major=true (M5) = TENDANCE : une fois la tendance posée, seules les cassures dans le MÊME sens comptent (BOS de continuation de
 *  structure) et la tendance ne s'inverse que si une clôture casse le swing MAJEUR d'origine (`base`) — un petit low/high de
 *  retracement cassé ne change rien. La cassure doit prendre le vrai swing high/low (le plus haut/bas de la jambe).
 *  major=false (M1) : tous les swings, les deux sens. */
function structure(bars, k, size, major) {
  const ev = []; let hi = null, lo = null, trend = 0, tb = null;   // tb = { p, i } swing majeur d'origine de la tendance
  const brk = (j, lv, up) => {
    const st = Math.max(0, lv.i - 24); let bi = -1;
    for (let q = st; q < j; q++) { if (bi < 0 || (up ? bars[q].l < bars[bi].l : bars[q].h > bars[bi].h)) bi = q; }
    if (bi < 0) return { ok: false };
    let ext = up ? -Infinity : Infinity;
    for (let q = bi; q < j; q++) ext = up ? Math.max(ext, bars[q].h) : Math.min(ext, bars[q].l);
    return { ok: up ? lv.p >= ext - 1e-9 : lv.p <= ext + 1e-9, base: { p: up ? bars[bi].l : bars[bi].h, i: bi } };
  };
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
    if (!major) {
      if (hi && b.c > hi.p) { ev.push({ i: j, dir: 1, level: hi.p, sh: hi.i, t: b.t + size }); hi = null; }
      else if (lo && b.c < lo.p) { ev.push({ i: j, dir: -1, level: lo.p, sh: lo.i, t: b.t + size }); lo = null; }
      continue;
    }
    if (trend !== 0 && (trend === 1 ? b.c < tb.p : b.c > tb.p)) {   // inversion : le swing majeur d'origine est cassé par une clôture
      const up = trend === -1; let bi = tb.i;
      for (let q = tb.i; q < j; q++) { if (up ? bars[q].l < bars[bi].l : bars[q].h > bars[bi].h) bi = q; }
      ev.push({ i: j, dir: up ? 1 : -1, level: tb.p, sh: tb.i, t: b.t + size, base: up ? bars[bi].l : bars[bi].h });
      trend = up ? 1 : -1; tb = { p: up ? bars[bi].l : bars[bi].h, i: bi }; hi = null; lo = null; continue;
    }
    if (trend !== -1 && hi && b.c > hi.p) { const r = brk(j, hi, true); if (r.ok) { ev.push({ i: j, dir: 1, level: hi.p, sh: hi.i, t: b.t + size, base: r.base.p }); trend = 1; tb = r.base; hi = null; continue; } }
    if (trend !== 1 && lo && b.c < lo.p) { const r = brk(j, lo, false); if (r.ok) { ev.push({ i: j, dir: -1, level: lo.p, sh: lo.i, t: b.t + size, base: r.base.p }); trend = -1; tb = r.base; lo = null; } }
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
  const c = Object.assign({}, DEF, o), s5 = structure(m5, c.k5, M5, true), s1 = structure(m1, c.k1, M1, false), m1t = m1.map(b => b.t), ev5 = [];
  for (let n = 0; n < s5.events.length; n++) {
    const e = s5.events[n], leg = legOf(m5, e); if (!leg) continue;
    const up = e.dir === 1, z = { t: e.t, i: e.i, dir: e.dir, level: e.level, lo: leg.ob.l, hi: leg.ob.h, ext: leg.ext, base: e.base, tTouch: Infinity, tDead: Infinity, tOpp: Infinity };
    for (let q = n + 1; q < s5.events.length; q++) if (s5.events[q].dir !== e.dir) { z.tOpp = s5.events[q].t; break; }
    const lim = Math.min(z.tOpp, e.t + c.maxAgeH * 3600000);
    for (let q = lowerIdx(m1t, e.t); q < m1.length && m1[q].t < lim; q++) {          // contact avec l'OB M5 (bougies M1)
      const b = m1[q]; if (up ? b.l <= z.hi : b.h >= z.lo) { z.tTouch = b.t + M1; break; }
    }
    for (let q = e.i + 1; q < m5.length && m5[q].t < lim; q++) {                      // invalidation : CLÔTURE M5 au-delà du swing majeur (base) — l'OB lui-même peut être traversé
      if (up ? m5[q].c < z.base : m5[q].c > z.base) { z.tDead = m5[q].t + M5; break; }
    }
    ev5.push(z);
  }
  const evAt1 = new Map(); s1.events.forEach(e => evAt1.set(e.i, e));
  return { sym, m5, m1, m1t, ev5, evAt1, spec: pairSpec(sym), cfg: c };
}

/** plan : SL min/max en pips, TP en RR, BE optionnel */
function mkPlan(P, c, type, dir, entry, extreme, id, z) {
  const sp = P.spec, min = c.slMinPips * sp.pip, max = c.slMaxPips * sp.pip, S = dir > 0;
  let slDist = Math.max(0, S ? entry - (extreme - sp.buf) : (extreme + sp.buf) - entry);
  if (slDist > max) return { skip: 'SL trop grand (' + r3(slDist / sp.pip) + ' pips > ' + c.slMaxPips + ')' };
  if (slDist < min) slDist = min;
  const tpDist = slDist * c.rr;
  return { id, type, dir, entry, sl: S ? entry - slDist : entry + slDist, tp: S ? entry + tpDist : entry - tpDist, be: c.beRatio > 0 ? (S ? entry + c.beRatio * tpDist : entry - c.beRatio * tpDist) : null, slDist, tpDist, rr: c.rr, bosT: z.t, obLo: z.lo, obHi: z.hi };
}

/** évalue UNE cassure M5 (candidate) à la clôture de la bougie M1 j */
function evalCand(P, c, j, z, T, price, e1) {
  const m1 = P.m1, up = z.dir === 1, dn = up ? 'BUY' : 'SELL', f = x => x.toFixed(x > 100 ? 2 : 5), touched = z.tTouch <= T;
  const wantR = c.mode === 'ALL' || c.mode === 'REVERSAL', wantC = c.mode === 'ALL' || c.mode === 'CONTINUATION', zt = dn + ' · OB M5 ' + f(z.lo) + ' – ' + f(z.hi);
  const r = { plan: null, reason: 'aucun setup', setup: { id: 'S' + (up ? 'B' : 'S') + z.t, dir: z.dir, bosT: z.t, level: z.level, ob5: { lo: z.lo, hi: z.hi }, touched }, stage: null };
  if (z.tDead <= T) { r.dead = true; r.reason = 'setup invalidé (swing majeur cassé)'; r.stage = { n: -1, label: 'SETUP INVALIDÉ', detail: dn + ' · clôture M5 au-delà du swing majeur' }; return r; }
  if (!touched) {
    r.stage = { n: 1, label: 'CASSURE M5 CONFIRMÉE · OB M5 NON TOUCHÉ', detail: zt + ' · attente du retour (reversal) ou d’un High/Low M1 cassé (continuation)' };
    if (wantC && e1 && e1.dir === z.dir && m1[e1.sh].t >= z.t && (up ? price > z.level : price < z.level)) {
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
    if (wantR && e1 && e1.dir === z.dir && e1.t >= z.tTouch) {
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

/** décision à la clôture de la bougie M1 d'indice j.
 *  On examine les cassures M5 récentes de même sens (la plus récente d'abord) : un setup plus ancien dont l'OB M5 n'a pas été
 *  touché reste valable même si le prix a fait une nouvelle cassure M5 depuis. Retourne aussi l'ÉTAPE (« en attente de … »). */
function decide(P, j, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, b = m1[j], T = b.t + M1, price = b.c;
  const out = { price, plan: null, setup: null, reason: 'aucun setup', stage: { n: 0, label: 'EN ATTENTE D’UNE CASSURE M5', detail: '' } };
  const hr = new Date(T).getUTCHours();
  if (c.session && !(hr >= 7 && hr < 16)) { out.reason = 'hors session'; out.stage = { n: -1, label: 'HORS SESSION (London / New York)', detail: '' }; return out; }
  const n = upperIdx(P.ev5, T, 't'); if (!n) return out;
  const newest = P.ev5[n - 1], e1 = P.evAt1.get(j); let best = null;
  for (let q = n - 1, cnt = 0; q >= 0 && cnt < 4; q--, cnt++) {
    const z = P.ev5[q]; if (z.dir !== newest.dir || T - z.t > c.maxAgeH * 3600000) break;
    const r = evalCand(P, c, j, z, T, price, e1);
    if (r.plan) { best = r; break; }
    if (!best || (!r.dead && (best.dead || (r.stage && best.stage && r.stage.n > best.stage.n)))) best = r;
  }
  if (!best) { out.reason = 'cassure M5 trop ancienne'; return out; }
  out.plan = best.plan; out.setup = best.setup; out.reason = best.reason; out.stage = best.stage;
  return out;
}

/** un ordre en attente est-il toujours valable ? */
function stillValid(P, plan, j) {
  const T = P.m1[j].t + M1, z = P.ev5.find(x => x.t === plan.bosT);
  if (!z) return { ok: false, reason: 'cassure M5 introuvable' };
  const n = upperIdx(P.ev5, T, 't'), last = n ? P.ev5[n - 1] : null;
  if (last && last.dir !== z.dir) return { ok: false, reason: 'structure M5 inversée' };
  if (z.tDead <= T) return { ok: false, reason: 'swing majeur cassé' };
  return { ok: true };
}

/* vie d'un ordre sur les bougies M1 (backtest) : SL prioritaire dans une même bougie */
function runOrder(plan, m1, i0, o) {
  const S = plan.dir > 0; let filled = false, stage = 0, sl = plan.sl, fillIdx = -1;
  const half = S ? plan.entry + 0.5 * plan.tpDist : plan.entry - 0.5 * plan.tpDist;
  const fin = (res, R, i) => ({ filled: true, res, R: R - (o.spread || 0) / plan.slDist, fillIdx, endIdx: i });
  for (let i = i0; i < m1.length; i++) {
    const b = m1[i];
    if (!filled) {
      if (o.market) { filled = true; fillIdx = i; }
      else {
        const touch = S ? b.l <= plan.entry : b.h >= plan.entry;
        if (!touch && (S ? b.h >= half : b.l <= half)) return { filled: false, cancel: 'loin', endIdx: i };
        if (!touch && (b.t + M1 >= (o.deadT || Infinity) || b.t + M1 >= (o.oppT || Infinity))) return { filled: false, cancel: 'invalidé', endIdx: i };
        if (!touch && i - i0 > o.expire) return { filled: false, cancel: 'expiré', endIdx: i };
        if (touch) { filled = true; fillIdx = i; }
      }
      if (!filled) continue;
      if (S ? b.l <= sl : b.h >= sl) return fin('SL', -1, i);
      continue;
    }
    if (S ? b.l <= sl : b.h >= sl) return stage ? fin('BE', 0, i) : fin('SL', -1, i);
    if (S ? b.h >= plan.tp : b.l <= plan.tp) return fin('TP', plan.rr, i);
    if (plan.be != null && !stage && (S ? b.h >= plan.be : b.l <= plan.be)) { stage = 1; sl = plan.entry; }
  }
  return { filled, open: true, endIdx: m1.length - 1, fillIdx };
}

/* backtest chronologique : 1 position à la fois par paire, maxPerDay trades / jour */
function backtest(P, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, trades = [], used = new Set(), perDay = {};
  const from = o.from || 0, to = o.to || Infinity, spread = o.spread != null ? o.spread : P.spec.spread;
  for (let j = 0; j < m1.length; j++) {
    const b = m1[j], T = b.t + M1; if (b.t < from) continue; if (T > to) break;
    if (!P.evAt1.has(j)) continue;
    const plan = decide(P, j, c).plan; if (!plan || used.has(plan.id)) continue;
    used.add(plan.id);
    const day = new Date(T).toISOString().slice(0, 10); if ((perDay[day] || 0) >= c.maxPerDay) continue;
    const z = P.ev5.find(x => x.t === plan.bosT) || {};
    const r = runOrder(plan, m1, j + 1, { market: plan.type === 'CONTINUATION', expire: c.expireMin, spread, deadT: z.tDead, oppT: z.tOpp });
    if (r.filled) { if (r.res) { perDay[day] = (perDay[day] || 0) + 1; trades.push({ t: m1[r.fillIdx].t, type: plan.type, dir: plan.dir, res: r.res, R: r3(r.R), rr: plan.rr, slDist: plan.slDist }); } if (r.open) break; j = r.endIdx; continue; }
    j = r.endIdx;
  }
  return trades;
}

/** P/L en $ : lot automatique (risque % du capital / SL), lot minimal du broker si trop petit, fixe (sans compounding) */
function pnlOf(trades, sim) {
  const risk$ = sim.capital * sim.riskPct / 100;
  for (const t of trades) {
    const per = t.slDist * sim.perLotPerPrice; if (!(per > 0)) continue;
    let lots = Math.floor(risk$ / per / sim.lotStep + 1e-9) * sim.lotStep; lots = Math.min(sim.maxLot, Math.max(sim.minLot, lots));
    t.pnl = r3(t.R * lots * per);
  }
}
function statsOf(tr, weeks) {
  const n = tr.length, c = r => tr.filter(x => x.res === r).length, tp = c('TP'), be = c('BE'), sl = c('SL'), R = tr.reduce((a, x) => a + x.R, 0), pnl = tr.reduce((a, x) => a + (x.pnl || 0), 0);
  const byType = t => { const a = tr.filter(x => x.type === t), w = a.filter(x => x.res === 'TP').length; return { trades: a.length, tp: w, sl: a.filter(x => x.res === 'SL').length, winTp: a.length ? Math.round(w / a.length * 1000) / 10 : 0, pnl: r3(a.reduce((q, x) => q + (x.pnl || 0), 0)) }; };
  return { trades: n, tp, be, sl, winTp: n ? Math.round(tp / n * 1000) / 10 : 0, rTotal: r3(R), pnl: r3(pnl), perWeek: weeks > 0 ? Math.round(n / weeks * 10) / 10 : 0, reversal: byType('REVERSAL'), continuation: byType('CONTINUATION') };
}

module.exports = { M1, M5, PAIR_MATCH, DEF, pairSpec, agg, structure, legOf, prep, decide, stillValid, runOrder, backtest, statsOf, pnlOf, mkPlan };
