'use strict';
/**
 * SCALP M5 → M1 — moteur de stratégie (fonctions pures, bougies FERMÉES uniquement, aucun repaint).
 *
 *  M5 : structure (swing high / swing low) → CASSURE = une bougie M5 CLÔTURE au-delà du dernier swing.
 *       On trace l'OB M5 = dernière bougie opposée avant l'impulsion qui a cassé (buy : bougie baissière / sell : haussière).
 *
 *  Modèle 1 — REVERSAL (retour sur l'OB M5) :
 *       le prix revient toucher l'OB M5 → on passe en M1 → on attend une CONFIRMATION M1 (cassure de structure M1 dans le sens du
 *       trade) → OB M1 à l'intérieur de l'OB M5 → ordre LIMIT sur l'OB M1.   SL au-delà du plus bas/haut du retour.
 *
 *  Modèle 2 — CONTINUATION (l'OB M5 n'est PAS touché) :
 *       après la cassure M5, le prix ne revient pas sur l'OB → on attend qu'un High M1 (buy) / Low M1 (sell) formé APRÈS la
 *       cassure soit cassé par une CLÔTURE M1 → entrée au marché.   SL au-delà du niveau M5 cassé.
 *
 *  SL : min / max en pips (Gold : 1 pip = 0,10 $ → 50 pips = 5,00 $, 70 pips = 7,00 $). Trop petit → élargi au minimum ; trop grand → setup ignoré.
 *  2 POSITIONS par setup (même entrée, même SL, LOT COMPLET sur chaque position — pas de partial) : position 1 → TP1 · position 2 → TP2
 *       RR 2 : TP1 = 1R · TP2 = 2R      |      RR 3 : TP1 = 1,5R · TP2 = 3R
 *       Dès que TP1 est touché → la position 2 passe à BE (SL = entrée).   TP1 + BE = GAGNANT.   TP1 + TP2 = gagnant.   SL avant TP1 = perdant.
 *       Annulation de l'ordre limit si OB M5 invalidé, structure M5 inversée, ou prix arrivé à TP1 sans remplir.
 *  Aucun profit n'est garanti : les chiffres du backtest sont des simulations.
 */
const M1 = 60000, M5 = 300000;
const PAIR_MATCH = { XAUUSD: /^(XAUUSD|GOLD|XAU)/, EURUSD: /^EURUSD/ };
const SESSION_START = 7, SESSION_END = 21;   // heures UTC : London (07h) + New York (jusqu'à 21h)
const DEF = { mode: 'ALL', rr: 2, entryAt: 'PROX', session: true, slMinPips: 50, slMaxPips: 70, maxAgeH: 4, expireMin: 120, maxPerDay: 3, k5: 2, k1: 2 };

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

/** swings (fractal k) + cassures par CLÔTURE (causal : un événement n'utilise que le passé) */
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
  const c = Object.assign({}, DEF, o), s5 = structure(m5, c.k5, M5), s1 = structure(m1, c.k1, M1), m1t = m1.map(b => b.t), ev5 = [];
  for (let n = 0; n < s5.events.length; n++) {
    const e = s5.events[n], leg = legOf(m5, e); if (!leg) continue;
    const up = e.dir === 1, z = { t: e.t, i: e.i, dir: e.dir, level: e.level, lo: leg.ob.l, hi: leg.ob.h, ext: leg.ext, tTouch: Infinity, tDead: Infinity, tOpp: Infinity };
    for (let q = n + 1; q < s5.events.length; q++) if (s5.events[q].dir !== e.dir) { z.tOpp = s5.events[q].t; break; }
    const lim = Math.min(z.tOpp, e.t + c.maxAgeH * 3600000);
    for (let q = lowerIdx(m1t, e.t); q < m1.length && m1[q].t < lim; q++) {          // contact avec l'OB M5 (bougies M1)
      const b = m1[q]; if (up ? b.l <= z.hi : b.h >= z.lo) { z.tTouch = b.t + M1; break; }
    }
    for (let q = e.i + 1; q < m5.length && m5[q].t < lim; q++) {                      // invalidation : CLÔTURE M5 au-delà de l'OB
      if (up ? m5[q].c < z.lo : m5[q].c > z.hi) { z.tDead = m5[q].t + M5; break; }
    }
    ev5.push(z);
  }
  const evAt1 = new Map(); s1.events.forEach(e => evAt1.set(e.i, e));
  return { sym, m5, m1, m1t, ev5, evAt1, spec: pairSpec(sym), cfg: c };
}

/** plan : SL min/max en pips ; 2 positions : TP1 = RR/2 (RR 2 → 1R, RR 3 → 1,5R) et TP2 = RR (2R ou 3R) */
function mkPlan(P, c, type, dir, entry, extreme, id, z) {
  const sp = P.spec, min = c.slMinPips * sp.pip, max = c.slMaxPips * sp.pip, S = dir > 0, rr = Number(c.rr) === 3 ? 3 : 2;
  let slDist = Math.max(0, S ? entry - (extreme - sp.buf) : (extreme + sp.buf) - entry);
  if (slDist > max) return { skip: 'SL trop grand (' + r3(slDist / sp.pip) + ' pips > ' + c.slMaxPips + ')' };
  if (slDist < min) slDist = min;
  const tp1Dist = slDist * rr / 2, tp2Dist = slDist * rr;
  return { id, type, dir, entry, sl: S ? entry - slDist : entry + slDist, tp1: S ? entry + tp1Dist : entry - tp1Dist, tp2: S ? entry + tp2Dist : entry - tp2Dist, slDist, tp1Dist, tp2Dist, rr, tp1R: rr / 2, bosT: z.t, obLo: z.lo, obHi: z.hi };
}

/** évalue UNE cassure M5 (candidate) à la clôture de la bougie M1 j */
function evalCand(P, c, j, z, T, price, e1) {
  const m1 = P.m1, up = z.dir === 1, dn = up ? 'BUY' : 'SELL', f = x => x.toFixed(x > 100 ? 2 : 5), touched = z.tTouch <= T;
  const wantR = c.mode === 'ALL' || c.mode === 'REVERSAL', wantC = c.mode === 'ALL' || c.mode === 'CONTINUATION', zt = dn + ' · OB M5 ' + f(z.lo) + ' – ' + f(z.hi);
  const r = { plan: null, reason: 'aucun setup', setup: { id: 'S' + (up ? 'B' : 'S') + z.t, dir: z.dir, bosT: z.t, level: z.level, ob5: { lo: z.lo, hi: z.hi }, touched }, stage: null };
  if (z.tDead <= T) { r.dead = true; r.reason = 'OB M5 invalidé'; r.stage = { n: -1, label: 'OB M5 INVALIDÉ', detail: dn + ' · clôture M5 au-delà de l’OB' }; return r; }
  if (!touched) {
    r.stage = { n: 1, label: 'CASSURE M5 CONFIRMÉE · OB M5 NON TOUCHÉ', detail: zt + ' · attente du retour (reversal) ou d’un High/Low M1 cassé (continuation)' };
    if (wantC && e1 && e1.dir === z.dir && m1[e1.sh].t >= z.t && (up ? price > z.level : price < z.level)) {
      let ext = z.level; for (let q = lowerIdx(P.m1t, z.t); q <= j; q++) ext = up ? Math.min(ext, m1[q].l) : Math.max(ext, m1[q].h);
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
  if (c.session && !(hr >= SESSION_START && hr < SESSION_END)) { out.reason = 'hors session'; out.stage = { n: -1, label: 'HORS SESSION (London / New York)', detail: '' }; return out; }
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
  if (z.tDead <= T) return { ok: false, reason: 'OB M5 invalidé' };
  return { ok: true };
}

/* vie d'un ordre sur les bougies M1 (backtest) : SL prioritaire dans une même bougie.
 * 2 positions, chacune avec le lot complet (1 R de risque chacune) : TP1 touché → position 2 à BE.
 *   SL avant TP1        → 'SL'    : −2 R  (les 2 positions perdent 1 R)
 *   TP1 puis retour BE  → 'TP1BE' : +RR/2 R   (position 1 = TP1, position 2 = 0)      (gagnant)
 *   TP1 puis TP2        → 'TP2'   : +RR/2 + RR R   (position 1 = TP1, position 2 = TP2)  (gagnant)
 *   RR 2 : SL −2 R · TP1+BE +1 R · TP1+TP2 +3 R      RR 3 : SL −2 R · TP1+BE +1,5 R · TP1+TP2 +4,5 R */
function runOrder(plan, m1, i0, o) {
  const S = plan.dir > 0; let filled = false, stage = 0, sl = plan.sl, fillIdx = -1;
  const fin = (res, R, i) => ({ filled: true, res, R: R - 2 * (o.spread || 0) / plan.slDist, fillIdx, endIdx: i });   // spread payé sur chacune des 2 positions
  const rTp1Be = plan.rr / 2, rTp2 = plan.rr / 2 + plan.rr;
  for (let i = i0; i < m1.length; i++) {
    const b = m1[i];
    if (!filled) {
      if (o.market) { filled = true; fillIdx = i; }
      else {
        const touch = S ? b.l <= plan.entry : b.h >= plan.entry;
        if (!touch && (S ? b.h >= plan.tp1 : b.l <= plan.tp1)) return { filled: false, cancel: 'loin', endIdx: i };
        if (!touch && (b.t + M1 >= (o.deadT || Infinity) || b.t + M1 >= (o.oppT || Infinity))) return { filled: false, cancel: 'invalidé', endIdx: i };
        if (!touch && i - i0 > o.expire) return { filled: false, cancel: 'expiré', endIdx: i };
        if (touch) { filled = true; fillIdx = i; }
      }
      if (!filled) continue;
      if (S ? b.l <= sl : b.h >= sl) return fin('SL', -2, i);
      continue;
    }
    if (S ? b.l <= sl : b.h >= sl) return stage ? fin('TP1BE', rTp1Be, i) : fin('SL', -2, i);
    if (S ? b.h >= plan.tp2 : b.l <= plan.tp2) return fin('TP2', rTp2, i);
    if (!stage && (S ? b.h >= plan.tp1 : b.l <= plan.tp1)) { stage = 1; sl = plan.entry; }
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

/** P/L en $ : lot automatique PAR POSITION (risque % du capital / SL pour CHAQUE position, lot complet, pas de partial), lot minimal du broker si trop petit, fixe (sans compounding) */
function pnlOf(trades, sim) {
  const risk$ = sim.capital * sim.riskPct / 100;
  for (const t of trades) {
    const per = t.slDist * sim.perLotPerPrice; if (!(per > 0)) continue;   // $ perdus par position si le SL est touché (= 1 R en $)
    let lots = Math.floor(risk$ / per / sim.lotStep + 1e-9) * sim.lotStep; lots = Math.min(sim.maxLot, Math.max(sim.minLot, lots));   // lot de CHAQUE position
    t.pnl = r3(t.R * lots * per);
  }
}
/** tp = TP1 + TP2 · be = TP1 + BE · win % = (TP1+TP2) + (TP1+BE) */
function statsOf(tr, weeks) {
  const n = tr.length, c = r => tr.filter(x => x.res === r).length, tp = c('TP2'), be = c('TP1BE'), sl = c('SL'), R = tr.reduce((a, x) => a + x.R, 0), pnl = tr.reduce((a, x) => a + (x.pnl || 0), 0);
  const byType = t => { const a = tr.filter(x => x.type === t); return { trades: a.length, win: a.filter(x => x.res !== 'SL').length }; };
  return { trades: n, tp, be, sl, win: n ? Math.round((tp + be) / n * 1000) / 10 : 0, rTotal: r3(R), pnl: r3(pnl), perWeek: weeks > 0 ? Math.round(n / weeks * 10) / 10 : 0, reversal: byType('REVERSAL'), continuation: byType('CONTINUATION') };
}

module.exports = { M1, M5, PAIR_MATCH, DEF, pairSpec, agg, structure, legOf, prep, decide, stillValid, runOrder, backtest, statsOf, pnlOf, mkPlan };
