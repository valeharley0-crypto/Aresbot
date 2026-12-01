'use strict';
/**
 * SCALP M5 → M1 — moteur de stratégie (fonctions pures, bougies FERMÉES uniquement, aucun repaint).
 *
 *  M5 : High / Low MAJEURS (Low = pivot le plus bas du leg · High = pivot le plus haut après ce Low) ; CASSURE (BOS) = une bougie M5 CLÔTURE au-delà. OB M5 = dernière bougie opposée avant l'impulsion.
 *       NOUVEAU SWING MAJEUR : si le High/Low majeur n'est PAS cassé et qu'un nouveau pivot MAJEUR (le plus haut/bas sur kMaj bougies M5 de chaque côté, 144 = 12 h) se forme, c'est ce nouveau swing qui devient la référence.
 *  La ZONE décide — un seul chemin par setup, jamais les deux à la fois :
 *   - OB M5 TOUCHÉ     → REVERSAL seulement : en M1, confirmation (cassure de structure M1) + OB M1 dans l'OB M5 → ordre LIMIT sur l'OB M1.
 *                        SL = extrême de l'impulsion M1.
 *   - OB M5 NON TOUCHÉ → CONTINUATION seulement : une CLÔTURE M1 casse le High M1 (buy) / Low M1 (sell) formé après la cassure M5 → marché.
 *                        SL = dernier swing M1 opposé.
 *  GESTION : 2 POSITIONS (pas de clôture partielle), même entrée, même SL, risque 1 % CHACUNE :
 *            Position 1 → TP1 = la moitié du TP2 (RR 2 → TP1 1:1 · RR 3 → TP1 1:1.5) · Position 2 → TP2 = RR 1:2 s'il y a une LIQUIDITÉ M1 devant (entre 1R et 3R), sinon RR 1:3 — choisi AUTOMATIQUEMENT par le robot.
 *            Dès que le prix touche TP1 : BE (SL à l'entrée) sur la position 2.   TP1 + BE = trade GAGNANT.   R : SL −2 · RR 2 : TP1+BE +1, TP1+TP2 +3 · RR 3 : TP1+BE +1.5, TP1+TP2 +4.5.
 *  SESSIONS (UTC) : London 07–12 h · New York 13–18 h (entrées seulement pendant ces sessions). UN trade par zone : quand le trade d'une zone est fini (TP ou SL), plus de trade tant qu'il n'y a pas une AUTRE zone.
 *  Après 2 trades GAGNANTS (TP1+BE ou TP1+TP2) dans la journée, le robot s'arrête jusqu'au lendemain. Pas d'autre limite de trades par jour.
 *  Un ordre limit en attente est retiré si une bougie M5 clôture au-delà de l'OB M5 ou si une cassure M5 opposée apparaît.
 *  SL min/max en pips (Gold : 1 pip = 0,10 $).
 */
const M1 = 60000, M5 = 300000;
const PAIR_MATCH = { XAUUSD: /^(XAUUSD|GOLD|XAU)/, EURUSD: /^EURUSD/ };
const DEF = { entryAt: 'PROX', slMinPips: 50, slMaxPips: 100, maxAgeH: 4, expireMin: 120, maxWinsPerDay: 2, k5: 2, k1: 2, kMaj: 144, liqLook: 180, liqK: 3 };
/** sessions de trading (heures UTC, fin exclue) : London + New York ; entrées seulement pendant ces sessions */
const SESSIONS = [{ id: 'LONDON', label: 'LONDON', from: 7, to: 12 }, { id: 'NEWYORK', label: 'NEW YORK', from: 13, to: 18 }];
function sessionOf(t) { const d = new Date(t), h = d.getUTCHours() + d.getUTCMinutes() / 60, s = SESSIONS.find(x => h >= x.from && h < x.to); return s ? { id: s.id, label: s.label, key: d.toISOString().slice(0, 10) + '|' + s.id } : null; }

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

/** M5 : High / Low MAJEURS (pas les petits swings). Low = pivot le plus bas du leg ; High = pivot le plus haut formé APRÈS ce Low.
 *  Un pivot plus bas que le Low le remplace (et le High est recalculé après lui) ; un pivot plus haut que le High le remplace.
 *  NOUVEAU SWING MAJEUR : un pivot MAJEUR (le plus haut/bas sur kMaj bougies M5 de chaque côté ; kMaj 144 = 12 h) qui se forme alors que le High/Low en cours n'est pas cassé devient la nouvelle référence,
 *  même s'il est moins extrême (le Low majeur plus récent remplace l'ancien ; le High majeur plus récent, formé après le Low, remplace l'ancien).
 *  Cassure (BOS) = bougie M5 qui CLÔTURE au-delà du High (buy) / sous le Low (sell) — causal, aucun repaint. Même format d'événements que structure(). */
function structureMajor(bars, k, size, kMaj) {
  kMaj = kMaj || 144; const ev = []; let hi = null, lo = null;
  const piv = (c, kk, up) => { for (let q = 1; q <= kk; q++) { if (up ? !(bars[c].h > bars[c - q].h && bars[c].h > bars[c + q].h) : !(bars[c].l < bars[c - q].l && bars[c].l < bars[c + q].l)) return false; } return true; };
  for (let j = 0; j < bars.length; j++) {
    const c = j - k;
    if (c >= k) {
      const isH = piv(c, k, true), isL = piv(c, k, false);
      if (isL && (!lo || bars[c].l < lo.p)) { lo = { i: c, p: bars[c].l }; hi = null; }
      if (isH && (!hi || bars[c].h > hi.p)) hi = { i: c, p: bars[c].h };
    }
    const cm = j - kMaj;                                   // pivot MAJEUR confirmé à cette bougie
    if (cm >= kMaj) {
      if (piv(cm, kMaj, false) && (!lo || cm > lo.i)) {    // nouveau Low majeur (plus récent) → référence ; High recalculé après lui
        lo = { i: cm, p: bars[cm].l }; hi = null;
        for (let q = cm + 1; q <= j - k; q++) { if (piv(q, k, true) && (!hi || bars[q].h > hi.p)) hi = { i: q, p: bars[q].h }; }
      }
      if (piv(cm, kMaj, true) && (!hi || cm > hi.i) && (!lo || cm > lo.i)) hi = { i: cm, p: bars[cm].h };   // nouveau High majeur (plus récent, après le Low)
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
  const c = Object.assign({}, DEF, o), s5 = structureMajor(m5, c.k5, M5, c.kMaj), s1 = structure(m1, c.k1, M1), m1t = m1.map(b => b.t), ev5 = [];
  for (const e of s5.events) {
    const leg = legOf(m5, e); if (!leg) continue;
    const up = e.dir === 1, z = { t: e.t, i: e.i, dir: e.dir, level: e.level, lo: leg.ob.l, hi: leg.ob.h, ext: leg.ext, tTouch: Infinity }, lim = e.t + c.maxAgeH * 3600000;
    for (let q = lowerIdx(m1t, e.t); q < m1.length && m1[q].t < lim; q++) {          // contact avec l'OB M5 (bougies M1)
      const b = m1[q]; if (up ? b.l <= z.hi : b.h >= z.lo) { z.tTouch = b.t + M1; break; }
    }
    ev5.push(z);
  }
  const evAt1 = new Map(); s1.events.forEach(e => evAt1.set(e.i, e));
  return { sym, m5, m1, m1t, m5t: m5.map(b => b.t), ev5, evAt1, spec: pairSpec(sym), cfg: c };
}

/** liquidité M1 devant l'entrée : pivot M1 (fractal liqK) formé pendant les liqLook dernières minutes, situé entre 1R et 3R dans le sens du trade
 *  (High pour un BUY, Low pour un SELL) ; retourne le plus proche, ou null s'il n'y en a pas */
function liquidityAhead(P, c, j, S, entry, slDist) {
  const m1 = P.m1, k = c.liqK, lo = Math.max(k, j - c.liqLook); let best = null;
  for (let q = j - k; q >= lo; q--) {
    let ok = true;
    for (let w = 1; w <= k && ok; w++) { if (S ? !(m1[q].h > m1[q - w].h && m1[q].h > m1[q + w].h) : !(m1[q].l < m1[q - w].l && m1[q].l < m1[q + w].l)) ok = false; }
    if (!ok) continue;
    const lvl = S ? m1[q].h : m1[q].l, d = S ? lvl - entry : entry - lvl;
    if (d >= slDist && d <= 3 * slDist && (!best || d < best.d)) best = { level: lvl, d };
  }
  return best ? { level: best.level, pips: Math.round(best.d / P.spec.pip) } : null;
}

/** plan : SL min/max en pips ; TP1 = RR/2 (position 1) ; TP2 (position 2) = RR 1:2 s'il y a une liquidité M1 devant, sinon RR 1:3 (choix automatique) ;
 *  cancelPx = 50 % du chemin vers TP2 (sert seulement à retirer un ordre limit non rempli) */
function mkPlan(P, c, type, dir, entry, extreme, id, z, j) {
  const sp = P.spec, min = c.slMinPips * sp.pip, max = c.slMaxPips * sp.pip, S = dir > 0;
  let slDist = Math.max(0, S ? entry - (extreme - sp.buf) : (extreme + sp.buf) - entry);
  if (slDist > max) return { skip: 'SL trop grand (' + r3(slDist / sp.pip) + ' pips > ' + c.slMaxPips + ')' };
  if (slDist < min) slDist = min;
  const liq = liquidityAhead(P, c, j, S, entry, slDist), rr = liq ? 2 : 3, tpDist = slDist * rr, tp1Dist = tpDist / 2, cancelDist = tpDist * 0.5;
  return { id, type, dir, entry, sl: S ? entry - slDist : entry + slDist, tp1: S ? entry + tp1Dist : entry - tp1Dist, tp: S ? entry + tpDist : entry - tpDist, cancelPx: S ? entry + cancelDist : entry - cancelDist, slDist, tp1Dist, tpDist, rr, liq, rrWhy: liq ? 'liquidité M1 à ' + liq.pips + ' pips' : 'pas de liquidité M1 devant', bosT: z.t, obLo: z.lo, obHi: z.hi };
}

/** évalue UNE cassure M5 à la clôture de la bougie M1 j : zone non touchée → continuation seulement ; zone touchée → reversal seulement */
function evalCand(P, c, j, z, T, price, e1) {
  const m1 = P.m1, up = z.dir === 1, dn = up ? 'BUY' : 'SELL', f = x => x.toFixed(x > 100 ? 2 : 5), touched = z.tTouch <= T, zt = dn + ' · OB M5 ' + f(z.lo) + ' – ' + f(z.hi);
  const r = { plan: null, reason: 'aucun setup', setup: { id: 'S' + (up ? 'B' : 'S') + z.t, dir: z.dir, bosT: z.t, level: z.level, ob5: { lo: z.lo, hi: z.hi }, touched }, stage: null };
  if (!touched) {
    r.stage = { n: 1, label: 'OB M5 NON TOUCHÉ → ENTRY CONTINUATION', detail: zt + ' · attente d’une clôture M1 au-delà du High/Low M1 (entrée au marché)' };
    if (e1 && e1.dir === z.dir && m1[e1.sh].t >= z.t && (up ? price > z.level : price < z.level)) {
      const q0 = lowerIdx(P.m1t, z.t); let ext = null;
      for (let q = j - 2; q >= q0 + 2 && ext == null; q--) {     // dernier swing M1 opposé (fractal 2) confirmé après la cassure M5
        if (up ? (m1[q].l < m1[q - 1].l && m1[q].l < m1[q - 2].l && m1[q].l < m1[q + 1].l && m1[q].l < m1[q + 2].l) : (m1[q].h > m1[q - 1].h && m1[q].h > m1[q - 2].h && m1[q].h > m1[q + 1].h && m1[q].h > m1[q + 2].h)) ext = up ? m1[q].l : m1[q].h;
      }
      if (ext == null) { ext = up ? Infinity : -Infinity; for (let q = q0; q <= j; q++) ext = up ? Math.min(ext, m1[q].l) : Math.max(ext, m1[q].h); }
      const plan = mkPlan(P, c, 'CONTINUATION', z.dir, price, ext, r.setup.id + '-C', z, j);
      if (plan.skip) r.reason = plan.skip; else { r.plan = plan; r.reason = 'setup CONTINUATION'; r.stage = { n: 3, label: 'ENTRY CONTINUATION · ENTRÉE AU MARCHÉ', detail: zt + ' · RR 1:' + plan.rr + ' (' + plan.rrWhy + ') · TP1 1:' + plan.rr / 2 }; }
    }
  } else {
    r.stage = { n: 2, label: 'OB M5 TOUCHÉ → ENTRY OB', detail: zt + ' · attente confirmation M1 + OB M1 (ordre limit)' };
    if (e1 && e1.dir === z.dir && e1.t >= z.tTouch) {
      const leg = legOf(m1, e1);
      if (leg && m1[leg.s].t >= z.t && (up ? leg.ext <= z.hi : leg.ext >= z.lo) && leg.ob.l <= z.hi && leg.ob.h >= z.lo) {
        const entry = c.entryAt === 'MID' ? (leg.ob.l + leg.ob.h) / 2 : (up ? leg.ob.h : leg.ob.l);
        if (up ? price > entry : price < entry) {
          const plan = mkPlan(P, c, 'REVERSAL', z.dir, entry, up ? Math.min(leg.ext, leg.ob.l) : Math.max(leg.ext, leg.ob.h), r.setup.id + '-R' + e1.t, z, j);
          if (plan.skip) r.reason = plan.skip; else { plan.ob1 = { lo: leg.ob.l, hi: leg.ob.h }; r.plan = plan; r.reason = 'setup REVERSAL'; r.stage = { n: 3, label: 'ENTRY OB · ORDRE LIMIT SUR OB M1', detail: zt + ' · RR 1:' + plan.rr + ' (' + plan.rrWhy + ') · TP1 1:' + plan.rr / 2 }; }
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
    if (c.skipZones && c.skipZones.has(z.t)) continue;   // zone déjà tradée (TP ou SL) : on attend une AUTRE zone
    const r = evalCand(P, c, j, z, T, price, e1);
    if (r.plan) { best = r; break; }
    if (!best || r.stage.n > best.stage.n) best = r;
  }
  const ses = sessionOf(T); out.session = ses;
  if (!best) return out;
  out.plan = best.plan; out.setup = best.setup; out.reason = best.reason; out.stage = best.stage;
  if (!ses) { out.plan = null; out.reason = 'hors session'; out.stage = { n: Math.min(best.stage.n, 2), label: 'HORS SESSION', detail: 'trades seulement pendant London 07–12 h et New York 13–18 h (UTC) · ' + best.stage.label }; }   // zone suivie, mais aucune entrée hors session
  return out;
}

/** instant où un ordre limit REVERSAL en attente devient invalide : une bougie M5 CLÔTURE au-delà de l'OB M5 (BUY : sous le bas · SELL : au-dessus du haut)
 *  ou une cassure M5 de sens OPPOSÉ apparaît (dans la durée de vie de l'ordre) ; Infinity si rien */
function invalidAt(P, plan, T, maxMin) {
  const up = plan.dir > 0, lim = T + (maxMin || 120) * 60000; let t1 = Infinity, t2 = Infinity;
  for (let q = lowerIdx(P.m5t, T - M5 + 1); q < P.m5.length && P.m5[q].t < lim; q++) { const b = P.m5[q]; if (up ? b.c < plan.obLo : b.c > plan.obHi) { t1 = b.t + M5; break; } }
  for (let q = upperIdx(P.ev5, T, 't'); q < P.ev5.length && P.ev5[q].t <= lim; q++) { if (P.ev5[q].dir !== plan.dir) { t2 = P.ev5[q].t; break; } }
  return Math.min(t1, t2);
}

/* vie d'un setup sur les bougies M1 (backtest) — 2 positions (TP1 / TP2), SL prioritaire dans une même bougie.
 * R = unité de risque d'UNE position (1 %) :  SL = −2 · TP1 puis BE = +r1 (TP1 = RR/2 → +1 ou +1.5) · TP1 puis TP2 = +r1 + RR (RR 1:2 → +3 · RR 1:3 → +4.5) */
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
        if (!touch && b.t + M1 >= (o.deadT || Infinity)) return { filled: false, cancel: 'invalidé', endIdx: i };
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

/* backtest chronologique : 1 setup à la fois ; UN trade par zone ; pause jusqu'au lendemain après 2 trades gagnants dans la journée ; o.diag (optionnel) = compteurs « entonnoir » */
function backtest(P, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, trades = [], used = new Set(), doneZones = new Set(), winsDay = {};
  const from = o.from || 0, to = o.to || Infinity, spread = o.spread != null ? o.spread : P.spec.spread, D = o.diag || null, inc = k => { if (D) D[k] = (D[k] || 0) + 1; };
  if (D) { const zs = P.ev5.filter(z => z.t >= from && z.t <= to); D.zones = (D.zones || 0) + zs.length; D.touched = (D.touched || 0) + zs.filter(z => isFinite(z.tTouch)).length; }
  for (let j = 0; j < m1.length; j++) {
    const b = m1[j], T = b.t + M1; if (b.t < from) continue; if (T > to) break;
    if (!P.evAt1.has(j)) continue;
    const plan = decide(P, j, Object.assign({}, c, { skipZones: doneZones })).plan; if (!plan || used.has(plan.id)) continue;
    used.add(plan.id); inc(plan.type === 'CONTINUATION' ? 'planCont' : 'planOb');
    const day = new Date(T).toISOString().slice(0, 10);
    if ((winsDay[day] || 0) >= c.maxWinsPerDay) { inc('blockedDay'); continue; }
    const deadT = plan.type === 'REVERSAL' ? invalidAt(P, plan, T, c.expireMin) : Infinity;
    const r = runOrder(plan, m1, j + 1, { market: plan.type === 'CONTINUATION', expire: c.expireMin, spread, deadT });
    if (r.filled) { doneZones.add(plan.bosT); if (r.res) { if (r.res === 'TP' || r.res === 'BE') winsDay[day] = (winsDay[day] || 0) + 1; trades.push({ t: m1[r.fillIdx].t, type: plan.type, dir: plan.dir, res: r.res, R: r3(r.R), rr: plan.rr, slDist: plan.slDist, zone: plan.bosT }); } if (r.open) break; j = r.endIdx; continue; }
    inc(r.cancel === 'invalidé' ? 'invalid' : 'unfilled');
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
/** TP1 + BE = trade gagnant (winBe). TP = TP1 puis TP2 ; BE = TP1 puis retour à l'entrée ; SL = stoppé avant TP1. Win rate = (TP + BE) / TOUS les trades terminés. */
function statsOf(tr, weeks) {
  const pc = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0, cnt = (a, r) => a.filter(x => x.res === r).length;
  const grp = a => { const w = cnt(a, 'TP'), bb = cnt(a, 'BE'); return { trades: a.length, tp: w, be: bb, sl: cnt(a, 'SL'), winBe: pc(w + bb, a.length), rTotal: r3(a.reduce((q, x) => q + x.R, 0)), pnl: r3(a.reduce((q, x) => q + (x.pnl || 0), 0)) }; };
  const g = grp(tr);
  return { trades: g.trades, tp: g.tp, be: g.be, sl: g.sl, winBe: g.winBe, winTp: pc(g.tp, g.trades), rTotal: g.rTotal, pnl: g.pnl, perWeek: weeks > 0 ? Math.round(tr.length / weeks * 10) / 10 : 0,
    reversal: grp(tr.filter(x => x.type === 'REVERSAL')), continuation: grp(tr.filter(x => x.type === 'CONTINUATION')), rr2: grp(tr.filter(x => x.rr === 2)), rr3: grp(tr.filter(x => x.rr === 3)) };
}

module.exports = { M1, M5, PAIR_MATCH, DEF, SESSIONS, sessionOf, pairSpec, agg, structure, structureMajor, legOf, prep, decide, runOrder, backtest, statsOf, pnlOf, mkPlan, liquidityAhead, invalidAt };
