'use strict';
/**
 * SCALP M5 → M1 — moteur de stratégie (fonctions pures, bougies FERMÉES uniquement, aucun repaint). Aucun filtre.
 *
 *  M5 : swing high / swing low bien formés (paire, fractal k5 = 2, sans longueur fixe) ; CASSURE = une bougie M5 CLÔTURE au-delà. OB M5 = dernière bougie opposée avant l'impulsion.
 *  La ZONE décide — un seul chemin par setup, jamais les deux à la fois :
 *   - OB M5 TOUCHÉ     → en M1 : on attend un PIQUE (buy) / CREUX (sell) M1 créé après le contact ; OB M1 = dernière bougie opposée avant l'extrême de la jambe (dans l'OB M5, ou qui dépasse un peu, sinon le plus proche à l'extérieur)
 *                        → ordre LIMIT sur l'OB M1 (REVERSAL, SL = extrême de la jambe M1).
 *                        Si l'OB M1 n'est PAS touché et qu'une bougie M1 CLÔTURE au-delà du pique/creux (buy : au-dessus · sell : en dessous) → CONTINUATION faha 2 : ordre limit annulé, entrée marché à la bougie suivante.
 *   - OB M5 NON TOUCHÉ → CONTINUATION seulement : une CLÔTURE M1 casse le High M1 (buy) / Low M1 (sell) formé après la cassure M5 → marché.
 *                        AJOUT : le High m1 / Low m1 = high / low de la bougie M1 qui a cassé le niveau M5 (1re clôture M1 au-delà du niveau, dans la bougie M5 de cassure) ;
 *                        dès qu'une bougie M1 CLÔTURE au-delà (buy : au-dessus du High m1 · sell : sous le Low m1), la cassure M5 étant confirmée et l'OB M5 toujours non touché → entrée à la bougie suivante (marché).
 *                        Si le prix revient dans l'OB M5 : plus de continuation, c'est le chemin REVERSAL ci-dessus qui s'applique.
 *                        SL = dernier swing M1 opposé.
 *  SESSIONS (UTC) : Asie 00:00–07:00 · London 07:00–11:00 · New York 12:30–16:00, lundi–vendredi. MAX 4 TRADES PAR JOUR ; une ZONE (cassure M5) ne donne qu'UN trade :
 *  après un TP / BE / SL on attend une NOUVELLE zone qui remplit toutes les conditions (sinon on attend le prochain High / Low). 2 SL dans la journée = stop jusqu'à demain.
 *  MARCHÉ RANGE : si le prix est entre le swing low (le PLUS BAS) et le swing high (le PLUS HAUT formé APRÈS ce low) M5, créés après la dernière cassure M5 → aucun trade (« Marché range ») jusqu'au prochain High / Low. Les swings formés À L'INTÉRIEUR sont ignorés : le swing d'origine reste.
 *  APRÈS UN SL : on attend une NOUVELLE zone dont le swing cassé est créé APRÈS le SL (nouveaux swing high / low) avant de retrader.
 *  SENS : celui de la DERNIÈRE cassure M5 (High M5 cassé → BUY · Low M5 cassé → SELL). [ancienne règle « une seule direction par session » retirée] 
 *  (ancien texte) : le sens de la PREMIÈRE cassure M5 (valide à l'ouverture de la session, sinon la 1re de la session) est le seul tradé ;
 *  si ce sens (ex. BUY) n'a pas de setup valide, le robot ne cherche JAMAIS d'entrée dans l'autre sens pendant cette session.
 *  GESTION : 2 POSITIONS (même entrée, même SL, risque total 1 %) · TP2 = RR 1:3 (CONTINUATION et REVERSAL).
 *            Position 1 (50 % du volume) → TP1 = 50 % du chemin vers TP2 (1,5R) · Position 2 (50 % du volume) → TP2. Quand la position 1 touche TP1, le SL de la position 2 passe à l'entrée (BE).
 *            Résultats : SL (−1R) · TP1 puis BE (+0,75R) · TP1 puis TP2 (+2,25R). Lot trop petit pour faire 2 positions : 1 seule position avec TP2 et BE à TP1 (0 · +3R).
 *  SL min/max en pips (Gold : 1 pip = 0,10 $).
 */
const M1 = 60000, M5 = 300000, M15 = 900000;
const PAIR_MATCH = { XAUUSD: /^(XAUUSD|GOLD|XAU)/, EURUSD: /^EURUSD/ };
const DEF = { rrCont: 3, rrRev: 3, tp1At: 0.5, part: 0.5, skipHours: [], sessOff: [], biasM15: false, k15: 2, entryAt: 'PROX', slMinPips: 50, slMaxPips: 100, maxAgeH: 4, expireMin: 120, maxPerDay: 4, k5: 2, k1: 2 };

function pairSpec(sym) {   // pip, buffer SL, spread (unités de prix)
  if (/XAU|GOLD/i.test(sym)) return { pip: 0.1, buf: 0.3, spread: 0.25 };
  if (/JPY/i.test(sym)) return { pip: 0.01, buf: 0.03, spread: 0.008 };
  return { pip: 0.0001, buf: 0.0003, spread: 0.00008 };
}
const r3 = x => Math.round(x * 1000) / 1000;
const lowerIdx = (arr, t) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < t) lo = m + 1; else hi = m; } return lo; };
const upperIdx = (arr, t, key) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if ((key ? arr[m][key] : arr[m]) <= t) lo = m + 1; else hi = m; } return lo; };

/** SESSIONS (heure UTC) : Asie 00:00–07:00 · London 07:00–11:00 · New York 12:30–16:00, lundi–vendredi. Hors session = aucun nouveau trade. (dans l'ordre chronologique de la journée) */
const SESSIONS = [
  { name: 'ASIE', from: 0, to: 7 * 60 },
  { name: 'LONDON', from: 7 * 60, to: 11 * 60 },
  { name: 'NEW YORK', from: 12 * 60 + 30, to: 16 * 60 }
];
function sessionAt(T) {
  const d = new Date(T), dow = d.getUTCDay(); if (dow === 0 || dow === 6) return null;
  const m = d.getUTCHours() * 60 + d.getUTCMinutes(), day0 = Math.floor(T / 86400000) * 86400000;
  for (const s of SESSIONS) if (m >= s.from && m < s.to) return { name: s.name, startT: day0 + s.from * 60000, endT: day0 + s.to * 60000 };
  return null;
}
/** prochaine session qui démarre après T (saute le week-end) */
function nextSession(T) {
  const day0 = Math.floor(T / 86400000) * 86400000;
  for (let k = 0; k < 8; k++) {
    const d0 = day0 + k * 86400000, dow = new Date(d0).getUTCDay(); if (dow === 0 || dow === 6) continue;
    for (const s of SESSIONS) { const st = d0 + s.from * 60000; if (st > T) return { name: s.name, startT: st, endT: d0 + s.to * 60000 }; }
  }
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

/** swing comme sur les captures : swing LOW = mèche la plus basse (plus bas pivot), swing HIGH = mèche la plus haute APRÈS ce low (plus haut pivot) ; cassure = CLÔTURE au-delà (causal : n'utilise que le passé) */
/** SWING M5 : swing high / swing low = mèche la plus haute / la plus basse confirmée par k bougies qui reviennent à l'intérieur (double top / bottom accepté).
 *  La structure doit être BIEN FORMÉE : un swing n'est pris en compte que si la paire existe (swing high ET swing low, comme sur les captures : un bas, un haut, le prix revient entre les deux).
 *  - un nouveau plus haut (plus haut que le swing high) efface le swing low d'avant : on repart du plus bas qui vient APRÈS lui ;
 *  - un nouveau plus bas (plus bas que le swing low) efface le swing high d'avant : on repart du plus haut qui vient APRÈS lui ;
 *  - un petit pivot plus bas / plus haut à l'intérieur de la jambe ne remplace PAS le swing (plus de « dernier pivot » qui change à chaque rebond).
 *  Pas bien formé (swing high ou swing low manquant) → aucune cassure n'est comptée : on attend, on n'en crée pas. */
function structure(bars, k, size, stable) {
  const ev = []; let hi = null, lo = null;
  for (let j = 0; j < bars.length; j++) {
    const c = j - k;
    if (c >= k) {
      let isH = true, isL = true;
      for (let q = 1; q <= k; q++) {
        if (!(bars[c].h > bars[c - q].h && bars[c].h >= bars[c + q].h)) isH = false;   // mèche la plus haute (double top accepté)
        if (!(bars[c].l < bars[c - q].l && bars[c].l <= bars[c + q].l)) isL = false;   // mèche la plus basse (double bottom accepté)
      }
      if (isL) { if (!lo) { lo = { i: c, p: bars[c].l }; if (stable) hi = null; } else if (bars[c].l < lo.p) { lo = { i: c, p: bars[c].l }; hi = null; } }   // M5 : le swing high est celui formé APRÈS le swing low
      if (isH) { if (!hi) hi = { i: c, p: bars[c].h }; else if (bars[c].h > hi.p) { hi = { i: c, p: bars[c].h }; if (!stable) lo = null; } }
    }
    const b = bars[j];
    if (hi && lo && b.c > hi.p) { ev.push({ i: j, dir: 1, level: hi.p, sh: hi.i, t: b.t + size }); hi = null; }          // paire swing high + swing low formée
    else if (hi && lo && b.c < lo.p) { ev.push({ i: j, dir: -1, level: lo.p, sh: lo.i, t: b.t + size }); lo = null; }
  }
  return { events: ev };
}

/** pivots M5 (même définition que structure) : { i, p, conf } — conf = heure où le pivot est confirmé (k bougies après) */
function pivots(bars, k, size) {
  const H = [], L = [];
  for (let c = k; c < bars.length - k; c++) {
    let isH = true, isL = true;
    for (let q = 1; q <= k; q++) { if (!(bars[c].h > bars[c - q].h && bars[c].h >= bars[c + q].h)) isH = false; if (!(bars[c].l < bars[c - q].l && bars[c].l <= bars[c + q].l)) isL = false; }
    if (isH) H.push({ i: c, p: bars[c].h, conf: bars[c + k].t + size });
    if (isL) L.push({ i: c, p: bars[c].l, conf: bars[c + k].t + size });
  }
  return { H, L };
}

/** SWING M5 — UNE SEULE SOURCE DE VÉRITÉ (cassures M5, zones, marché range et affichage du panel utilisent exactement la même paire de swings).
 *  On prend le swing AKAIKY (le plus proche du prix) ET MIRAFITRA (bien structuré) :
 *  - pivots confirmés (fractal k : k bougies qui reviennent à l'intérieur) ; la suite des swings s'ALTERNE toujours : bas, haut, bas, haut… ;
 *  - deux pivots de même type d'affilée = une seule jambe : seul le plus extrême compte (plus haut / plus bas), les petits pivots inutiles sont ignorés ;
 *  - la paire active = les DEUX DERNIERS swings (le swing low et le swing high les plus récents) ; tant qu'ils ne sont pas formés → aucune cassure : on attend, on n'en crée pas ;
 *  - une bougie M5 qui CLÔTURE au-delà du swing high (BUY) / du swing low (SELL) = CASSURE ; on repart de ZÉRO : les swings d'avant ne comptent plus, on cherche un NOUVEAU swing low et high ;
 *  - dans un marché qui mirange, de nouveaux swings se forment à l'intérieur et la paire se met à jour sur les plus récents.
 *  → events = cassures · loA[j] / hiA[j] = la paire active après la bougie M5 j (null tant qu'elle n'est pas formée). */
function swingsM5(m5, k, size) {
  const pv = pivots(m5, k, size), ps = pv.H.map(p => ({ i: p.i, p: p.p, h: true })).concat(pv.L.map(p => ({ i: p.i, p: p.p, h: false }))).sort((a, b) => a.i - b.i || (a.h ? 1 : -1));
  const loA = new Array(m5.length).fill(null), hiA = new Array(m5.length).fill(null), events = []; let Z = [], n = 0, zi = -1;   // Z = suite alternée des swings depuis la dernière cassure ; zi = bougie M5 de cette cassure
  for (let j = 0; j < m5.length; j++) {
    while (n < ps.length && ps[n].i + k <= j) {
      const p = ps[n++]; if (p.i <= zi) continue;
      const last = Z[Z.length - 1];
      if (!last || last.h !== p.h) Z.push(p);
      else if (p.h ? p.p > last.p : p.p < last.p) Z[Z.length - 1] = p;   // même type : seul le plus extrême de la jambe compte
    }
    let lo = null, hi = null;
    if (Z.length >= 2) { const a = Z[Z.length - 1], b = Z[Z.length - 2]; lo = a.h ? b : a; hi = a.h ? a : b; }
    const bar = m5[j];
    if (lo && hi && bar.c > hi.p) { events.push({ i: j, dir: 1, level: hi.p, sh: hi.i, t: bar.t + size }); Z = []; zi = j; lo = null; hi = null; }
    else if (lo && hi && bar.c < lo.p) { events.push({ i: j, dir: -1, level: lo.p, sh: lo.i, t: bar.t + size }); Z = []; zi = j; lo = null; hi = null; }
    loA[j] = lo; hiA[j] = hi;
  }
  return { events, loA, hiA, H: pv.H, L: pv.L };
}

/** jambe d'impulsion d'une cassure : extrême du retour (s) + OB = dernière bougie opposée avant ce point */
function legOf(bars, ev) {
  const up = ev.dir === 1; let s = -1;
  for (let q = ev.sh + 1; q <= ev.i; q++) { if (s < 0 || (up ? bars[q].l < bars[s].l : bars[q].h > bars[s].h)) s = q; }
  if (s < 0) return null;
  let ob = null;
  for (let q = s; q >= Math.max(ev.sh + 1, s - 3); q--) { if (up ? bars[q].c < bars[q].o : bars[q].c > bars[q].o) { ob = bars[q]; break; } }   // BUY → OB = dernière bougie SELL ; SELL → OB = dernière bougie BUY ; DANS la jambe de la cassure (après le swing cassé)
  if (!ob) return null;                                                                                                                         // aucune bougie opposée dans la jambe → pas d'OB, pas de setup
  return { s, ext: up ? bars[s].l : bars[s].h, ob: { t: ob.t, l: ob.l, h: ob.h } };
}

/** préparation (calculée UNE fois ; utilisée par le live ET par le backtest) */
function prep(sym, m5, m1, o) {
  const c = Object.assign({}, DEF, o), s5 = swingsM5(m5, c.k5, M5), s1 = structure(m1, c.k1, M1), m1t = m1.map(b => b.t), ev5 = [];
  for (const e of s5.events) {
    const leg = legOf(m5, e);   // pas d'OB M5 dans la cassure → on garde la cassure SANS OB : on attend la confirmation CONTINUATION
    const up = e.dir === 1, z = { t: e.t, i: e.i, dir: e.dir, level: e.level, lo: leg ? leg.ob.l : null, hi: leg ? leg.ob.h : null, ext: leg ? leg.ext : null, noOB: !leg, tTouch: Infinity, shT: m5[e.sh].t }, lim = e.t + c.maxAgeH * 3600000;
    for (let q = lowerIdx(m1t, e.t); leg && q < m1.length && m1[q].t < lim; q++) {          // contact avec l'OB M5 (bougies M1)
      const b = m1[q]; if (up ? b.l <= z.hi : b.h >= z.lo) { z.tTouch = b.t + M1; break; }
    }
    // CONTINUATION (OB M5 non touché) : High m1 (buy) / Low m1 (sell) = l'extrême (plus haut / plus bas) de la bougie M5 qui a cassé le niveau (ligne bleue) ;
    // z.jt = 1re bougie M1 qui CLÔTURE au-delà de cet extrême, la cassure M5 étant déjà confirmée (clôture M5) et l'OB M5 pas encore touché ; -1 si aucune
    z.jt = -1; z.refPx = null;
    let ref = null;
    for (let q = lowerIdx(m1t, e.t - M5); q < m1.length && m1[q].t < e.t; q++) { ref = ref == null ? (up ? m1[q].h : m1[q].l) : (up ? Math.max(ref, m1[q].h) : Math.min(ref, m1[q].l)); }
    if (ref != null) {
      z.refPx = ref;
      for (let q = lowerIdx(m1t, e.t); q < m1.length && m1[q].t < lim; q++) {
        if (m1[q].t + M1 >= z.tTouch) break;     // OB M5 touché : plus de continuation (reversal)
        if (up ? m1[q].c > ref : m1[q].c < ref) { z.jt = q; break; }
      }
    }
    // OB M5 TOUCHÉ : pique (buy) / creux (sell) M1 créé après le contact → OB M1 (limit) ; z.pq = liste des piques (jf = 1re bougie M1 qui touche l'OB M1, jc = 1re clôture M1 au-delà du pique)
    z.pq = [];
    if (z.tTouch < Infinity) {
      const qT = lowerIdx(m1t, z.tTouch - M1), K = c.k1;
      for (let p = qT + 1; p + K < m1.length && m1[p].t < lim && z.pq.length < 40; p++) {
        if (p - K < 0) continue;
        let isP = true;
        for (let q = 1; q <= K; q++) { if (!(up ? (m1[p].h > m1[p - q].h && m1[p].h >= m1[p + q].h) : (m1[p].l < m1[p - q].l && m1[p].l <= m1[p + q].l))) isP = false; }
        if (!isP) continue;
        let sx = qT; for (let q = qT; q <= p; q++) { if (up ? m1[q].l < m1[sx].l : m1[q].h > m1[sx].h) sx = q; }   // extrême de la jambe (plus bas / plus haut depuis le contact)
        if (sx >= p) continue;
        let ob = m1[sx]; for (let q = sx; q >= Math.max(0, sx - 3); q--) { if (up ? m1[q].c < m1[q].o : m1[q].c > m1[q].o) { ob = m1[q]; break; } }
        const H = up ? m1[p].h : m1[p].l, entry = c.entryAt === 'MID' ? (ob.l + ob.h) / 2 : (up ? ob.h : ob.l), j0 = p + K;
        let jf = -1, jc = -1;
        for (let q = j0; q < m1.length && m1[q].t < lim; q++) {
          if (jf < 0 && (up ? m1[q].l <= entry : m1[q].h >= entry)) jf = q;
          if (jc < 0 && q > j0 && (up ? m1[q].c > H : m1[q].c < H)) jc = q;
          if (jf >= 0 && jc >= 0) break;
        }
        z.pq.push({ p, s: sx, j0, H, ob: { l: ob.l, h: ob.h }, entry, jf, jc });
      }
    }
    ev5.push(z);
  }
  const contAt = new Set(); ev5.forEach(z => { if (z.jt >= 0) contAt.add(z.jt); z.pq.forEach(x => { contAt.add(x.j0); if (x.jc >= 0 && (x.jf < 0 || x.jf > x.jc)) contAt.add(x.jc); }); });
  const evAt1 = new Map(); s1.events.forEach(e => evAt1.set(e.i, e));
  // BIAS M15 (filtre optionnel) : sens de la dernière cassure de structure M15 (bougies M15 complètes, sans repaint)
  const m15 = agg(m1, M15, m1.length ? m1[m1.length - 1].t + M1 : 0), ev15 = structure(m15, c.k15, M15).events.map(e => ({ t: e.t, dir: e.dir }));
  const pv = { H: s5.H, L: s5.L }, rt = { loA: s5.loA, hiA: s5.hiA };   // la MÊME paire de swings pour les zones, le range et l'affichage
  return { sym, m5, m1, m1t, ev5, evAt1, contAt, pH: pv.H, pL: pv.L, m5t: m5.map(b => b.t), rLo: rt.loA, rHi: rt.hiA, ev15, spec: pairSpec(sym), cfg: c };
}

/** plan : SL min/max en pips · UNE position · TP2 = RR 1:3 · TP1 = tp1At (50 %) du chemin vers TP2 : clôture partielle (part = 50 % du volume) + BE ; cancelPx = 50 % du chemin (retire un ordre limit non rempli) */
function mkPlan(P, c, type, dir, entry, extreme, id, z) {
  const sp = P.spec, min = c.slMinPips * sp.pip, max = c.slMaxPips * sp.pip, S = dir > 0;
  let slDist = Math.max(0, S ? entry - (extreme - sp.buf) : (extreme + sp.buf) - entry);
  if (slDist > max) return { skip: 'SL trop grand (' + r3(slDist / sp.pip) + ' pips > ' + c.slMaxPips + ')' };
  if (slDist < min) slDist = min;
  const rr = type === 'CONTINUATION' ? c.rrCont : c.rrRev, tpDist = slDist * rr, tp1Dist = tpDist * c.tp1At, cancelDist = tpDist * 0.5;
  return { id, type, dir, entry, sl: S ? entry - slDist : entry + slDist, tp1: S ? entry + tp1Dist : entry - tp1Dist, tp: S ? entry + tpDist : entry - tpDist, cancelPx: S ? entry + cancelDist : entry - cancelDist, slDist, tp1Dist, tpDist, rr, bosT: z.t, obLo: z.lo, obHi: z.hi };
}

/** évalue UNE cassure M5 à la clôture de la bougie M1 j : zone non touchée → continuation seulement ; zone touchée → reversal seulement */
function evalCand(P, c, j, z, T, price, e1) {
  const m1 = P.m1, up = z.dir === 1, dn = up ? 'BUY' : 'SELL', f = x => x.toFixed(x > 100 ? 2 : 5), touched = z.tTouch <= T; let zt = dn + (z.noOB ? ' · pas d’OB M5' : ' · OB M5 ' + f(z.lo) + ' – ' + f(z.hi));
  const r = { plan: null, reason: 'aucun setup', setup: { id: 'S' + (up ? 'B' : 'S') + z.t, dir: z.dir, bosT: z.t, level: z.level, ob5: z.noOB ? null : { lo: z.lo, hi: z.hi }, touched }, stage: null };
  if (!touched) {
    r.stage = { n: 1, label: 'CASSURE M5 CONFIRMÉE · OB M5 NON TOUCHÉ', detail: zt + ' · attente du retour (reversal) ou d’une clôture M1 au-delà du ' + (up ? 'High' : 'Low') + ' m1 de la bougie qui a cassé le M5' + (z.refPx != null ? ' (' + f(z.refPx) + ')' : '') + ' (continuation)' };
    const trigOld = e1 && e1.dir === z.dir && m1[e1.sh].t >= z.t && (up ? price > z.level : price < z.level), trigNew = z.jt === j && (up ? price > z.refPx : price < z.refPx);   // trigNew : clôture M1 au-delà du High/Low m1 de la bougie qui a cassé le M5
    if (trigOld || trigNew) {
      const q0 = lowerIdx(P.m1t, z.t); let ext = null;
      for (let q = j - 2; q >= q0 + 2 && ext == null; q--) {     // dernier swing M1 opposé (fractal 2) confirmé après la cassure M5
        if (up ? (m1[q].l < m1[q - 1].l && m1[q].l < m1[q - 2].l && m1[q].l < m1[q + 1].l && m1[q].l < m1[q + 2].l) : (m1[q].h > m1[q - 1].h && m1[q].h > m1[q - 2].h && m1[q].h > m1[q + 1].h && m1[q].h > m1[q + 2].h)) ext = up ? m1[q].l : m1[q].h;
      }
      if (ext == null) { ext = up ? Infinity : -Infinity; for (let q = q0; q <= j; q++) ext = up ? Math.min(ext, m1[q].l) : Math.max(ext, m1[q].h); }
      const plan = mkPlan(P, c, 'CONTINUATION', z.dir, price, ext, r.setup.id + '-C', z);
      if (plan.skip) r.reason = plan.skip; else { r.plan = plan; r.reason = 'setup CONTINUATION'; r.stage = { n: 3, label: 'CONTINUATION CONFIRMÉE · ENTRÉE MARCHÉ', detail: zt }; }
    }
  } else {
    const tt = new Date(z.tTouch).toISOString().slice(11, 16) + ' UTC';
    zt += ' · touché à ' + tt;
    r.stage = { n: 2, label: 'OB M5 TOUCHÉ · ATTENTE ' + (up ? 'PIQUE' : 'CREUX') + ' M1', detail: zt };
    let pq = null; for (let q = (z.pq || []).length - 1; q >= 0; q--) { if (z.pq[q].j0 <= j) { pq = z.pq[q]; break; } }
    if (pq) {
      const obTouched = pq.jf >= 0 && pq.jf <= j, broke = pq.jc >= 0 && j >= pq.jc;
      r.stage = { n: 2, label: (up ? 'PIQUE' : 'CREUX') + ' M1 CONFIRMÉ · ATTENTE OB M1', detail: zt + ' · OB M1 ' + f(pq.ob.l) + ' – ' + f(pq.ob.h) + ' · clôture M1 ' + (up ? 'au-dessus de ' : 'sous ') + f(pq.H) + ' = continuation' };
      if (!obTouched && pq.jc === j && (up ? price > pq.H : price < pq.H)) {
        // CONTINUATION faha 2 : l'OB M1 n'a pas été touché, une bougie M1 a CLÔTURÉ au-delà du pique/creux créé dans la zone → entrée marché (bougie suivante)
        const plan = mkPlan(P, c, 'CONTINUATION', z.dir, price, up ? m1[pq.s].l : m1[pq.s].h, r.setup.id + '-C2-' + pq.p, z);
        if (plan.skip) r.reason = plan.skip; else { plan.sub = 2; r.plan = plan; r.reason = 'setup CONTINUATION (faha 2)'; r.stage = { n: 3, label: 'CONTINUATION (OB M1 NON TOUCHÉ) · ENTRÉE MARCHÉ', detail: zt }; }
      } else if (!obTouched && !broke && (up ? price > pq.entry : price < pq.entry)) {
        const plan = mkPlan(P, c, 'REVERSAL', z.dir, pq.entry, up ? Math.min(m1[pq.s].l, pq.ob.l) : Math.max(m1[pq.s].h, pq.ob.h), r.setup.id + '-R' + pq.p, z);
        if (plan.skip) r.reason = plan.skip; else { plan.ob1 = { lo: pq.ob.l, hi: pq.ob.h }; plan.abortPx = pq.H; plan.watch = true; /* watch : pas d'ordre limit, le robot entre AU MARCHÉ dès que le prix touche l'OB M1 */ r.plan = plan; r.reason = 'setup REVERSAL'; r.stage = { n: 3, label: 'OB M1 CONFIRMÉ · ENTRÉE MARCHÉ DÈS QUE LE PRIX TOUCHE L’OB M1', detail: zt }; }
      }
    }
  }
  return r;
}

/** direction de la session : sens de la PREMIÈRE cassure M5 survenue depuis (ouverture de la session − maxAgeH) ; verrouillée pour toute la session (déterministe : même résultat en live et en backtest) */
function lockDir(P, T, c, ss) {
  const lim = ss.startT - c.maxAgeH * 3600000; let first = -1;
  for (let q = upperIdx(P.ev5, T, 't') - 1; q >= 0 && P.ev5[q].t >= lim; q--) first = q;
  return first < 0 ? 0 : P.ev5[first].dir;
}

/** décision à la clôture de la bougie M1 d'indice j : cassures M5 récentes (la plus récente d'abord) ; chacune suit SON chemin selon sa zone ; seul le sens verrouillé de la session est évalué */
/** bias M15 à l'instant T : +1 haussier / −1 baissier / 0 inconnu (pas de blocage) */
function biasM15(P, T) { const n = upperIdx(P.ev15 || [], T, 't'); return n > 0 ? P.ev15[n - 1].dir : 0; }

/** zone terminée : plus rien à attendre dessus */
function zoneDone(P, z, j, T) {
  if (z.tTouch > T) return z.jt >= 0 && j > z.jt;                                   // OB M5 non touché : la clôture de continuation est passée
  let pq = null; for (let q = (z.pq || []).length - 1; q >= 0; q--) { if (z.pq[q].j0 <= j) { pq = z.pq[q]; break; } }
  return !!pq && ((pq.jc >= 0 && j > pq.jc) || (pq.jf >= 0 && j > pq.jf));        // OB touché : pique cassé (continuation passée) ou OB M1 déjà touché
}

function decide(P, j, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, b = m1[j], T = b.t + M1, price = b.c;
  const out = { price, plan: null, setup: null, reason: 'aucun setup', stage: { n: 0, label: 'EN ATTENTE D’UNE CASSURE M5', detail: '' } };
  const n = upperIdx(P.ev5, T, 't'), e1 = P.evAt1.get(j), ss = sessionAt(T); let best = null, dir0;
  // MARCHÉ RANGE : prix entre le dernier swing high et le dernier swing low M5 (tous deux créés après la dernière cassure M5) → aucun trade jusqu'au prochain High / Low
  const jj = upperIdx(P.m5t, T - M5) - 1, pl = jj >= 0 ? P.rLo[jj] : null, ph = jj >= 0 ? P.rHi[jj] : null;
  out.swing = { lo: pl ? pl.p : null, hi: ph ? ph.p : null };
  const swTxt = 'Swing M5 : high ' + (ph ? ph.p.toFixed(2) : '— (pas formé)') + ' · low ' + (pl ? pl.p.toFixed(2) : '— (pas formé)');
  if (!c.rangeOff) {
    if (ph && pl && price < ph.p && price > pl.p) { out.range = true; out.reason = 'marché range'; out.stage = { n: 0, label: 'MARCHÉ RANGE', detail: 'prix entre le swing low ' + pl.p.toFixed(2) + ' et le swing high ' + ph.p.toFixed(2) + ' (M5) · aucun trade · attente du prochain High / Low' }; return out; }
  }

  // SENS = celui de la DERNIÈRE cassure M5 encore valide (si le High M5 casse après un SELL → on cherche BUY ; si le Low M5 casse → SELL)
  dir0 = n > 0 && T - P.ev5[n - 1].t <= c.maxAgeH * 3600000 ? P.ev5[n - 1].dir : 0;
  for (let q = n - 1, cnt = 0; q >= 0 && cnt < 4; q--, cnt++) {
    const z = P.ev5[q]; if (T - z.t > c.maxAgeH * 3600000) break;
    if (z.dir !== dir0) continue;
    if (c.usedZones && c.usedZones.has(z.dir + '|' + z.t)) continue;   // zone déjà tradée : il faut une NOUVELLE zone
    if (c.minZoneT && z.t <= c.minZoneT) continue;                     // après un TP / SL / BE : on attend une zone VRAIMENT NOUVELLE (cassure M5 faite après la clôture du trade)
    if (c.minSwingT && z.shT < c.minSwingT) continue;                  // après un SL : le swing cassé doit être créé APRÈS le SL (nouveaux swing high / low)
    if (zoneDone(P, z, j, T)) continue;   // zone terminée (continuation déjà passée, pique cassé…) : on ne la laisse pas en attente, on attend une nouvelle zone
    const r = evalCand(P, c, j, z, T, price, e1);
    if (r.plan) { best = r; break; }
    if (!best) best = r;   // la zone la plus RÉCENTE s'affiche (une vieille zone ne masque plus la nouvelle)
  }
  if (!best) { out.stage = Object.assign({}, out.stage, { detail: (out.stage.detail ? out.stage.detail + ' · ' : '') + swTxt }); return out; }
  out.plan = best.plan; out.setup = best.setup; out.reason = best.reason; out.stage = Object.assign({}, best.stage, { detail: (best.stage && best.stage.detail ? best.stage.detail + ' · ' : '') + swTxt });
  if (c.biasM15 && out.plan) { const bias = biasM15(P, T); if (bias !== 0 && out.plan.dir !== bias) { out.reason = 'bias M15 ' + (bias > 0 ? 'BUY' : 'SELL') + ' : setup contre le bias ignoré'; out.plan = null; } }
  return out;
}

/* vie d'un setup sur les bougies M1 (backtest) — UNE position, SL prioritaire dans une même bougie.
 * R = risque du trade (1 %) ; f = part du volume fermée à TP1 (50 %) :  SL = −1 · TP1 puis BE = f·r1 (r1 = 1,5 → +0,75) · TP1 puis TP2 = f·r1 + (1−f)·RR (→ +2,25) ; le spread est déduit une fois */
function runOrder(plan, m1, i0, o) {
  const S = plan.dir > 0, f = o.part != null ? o.part : 0.5, r1 = plan.tp1Dist / plan.slDist, cost = (o.spread || 0) / plan.slDist; let filled = false, tp1 = false, fillIdx = -1;
  const base = res => res === 'SL' ? -1 : res === 'BE' ? f * r1 : f * r1 + (1 - f) * plan.rr;
  const fin = (res, i) => ({ filled: true, res, R: base(res) - cost, cost, r1, fillIdx, endIdx: i }), slHit = b => S ? b.l <= plan.sl : b.h >= plan.sl, enHit = b => S ? b.l <= plan.entry : b.h >= plan.entry, tp1Hit = b => S ? b.h >= plan.tp1 : b.l <= plan.tp1, farHit = b => S ? b.h >= plan.cancelPx : b.l <= plan.cancelPx, tpHit = b => S ? b.h >= plan.tp : b.l <= plan.tp;
  for (let i = i0; i < m1.length; i++) {
    const b = m1[i];
    if (!filled) {
      if (o.market) { filled = true; fillIdx = i; }
      else {
        const touch = enHit(b);
        if (!touch && o.abortPx != null && (S ? b.c > o.abortPx : b.c < o.abortPx)) return { filled: false, cancel: 'cont', endIdx: i };   // clôture M1 au-delà du pique/creux sans toucher l'OB M1 : ordre annulé → continuation faha 2
        if (!touch && farHit(b)) return { filled: false, cancel: 'loin', endIdx: i };
        if (!touch && i - i0 > o.expire) return { filled: false, cancel: 'expiré', endIdx: i };
        if (touch) { filled = true; fillIdx = i; }
      }
      if (!filled) continue;
      if (slHit(b)) return fin('SL', i);
      continue;
    }
    if (!tp1) {
      if (slHit(b)) return fin('SL', i);
      if (tp1Hit(b)) {
        tp1 = true;                                   // TP1 touché : partiel + BE sur le reste
        if (enHit(b)) return fin('BE', i);           // même bougie : cas défavorable (retour à l'entrée)
        if (tpHit(b)) return fin('TP', i);
      }
      continue;
    }
    if (enHit(b)) return fin('BE', i);
    if (tpHit(b)) return fin('TP', i);
  }
  return { filled, open: true, endIdx: m1.length - 1, fillIdx };
}

/* backtest chronologique : 1 setup à la fois · sessions Asie/London/NY uniquement · max 4 trades/jour · 1 trade par ZONE (après TP/BE/SL : nouvelle zone)
 * une seule direction par session · après 2 SL dans la journée : plus de trade jusqu'au lendemain (UTC) */
function backtest(P, o) {
  const c = Object.assign({}, P.cfg, o), m1 = P.m1, trades = [], used = new Set(), zoneUsed = new Set(), perDay = {}, slDay = {};
  let lastSlT = 0, lastCloseT = 0;
  const from = o.from || 0, to = o.to || Infinity, spread = o.spread != null ? o.spread : P.spec.spread, iso = t => new Date(t).toISOString().slice(0, 10);
  for (let j = 0; j < m1.length; j++) {
    const b = m1[j], T = b.t + M1; if (b.t < from) continue; if (T > to) break;
    if (!P.evAt1.has(j) && !P.contAt.has(j)) continue;
    const day = iso(T), ss = sessionAt(T); if (!ss) continue;
    if ((c.sessOff || []).includes(ss.name) || (c.skipHours || []).includes(new Date(T).getUTCHours())) continue;   // session désactivée / heure exclue
    if ((slDay[day] || 0) >= 2 || (perDay[day] || 0) >= c.maxPerDay || ss.endT - T < 120000) continue;
    const dec = decide(P, j, Object.assign({}, c, { usedZones: zoneUsed, minSwingT: lastSlT, minZoneT: lastCloseT })), plan = dec.plan;
    if (!plan) continue;
    if (used.has(plan.id)) continue;
    used.add(plan.id);
    const expire = Math.min(c.expireMin, Math.floor((ss.endT - T) / 60000));   // l'ordre limit est retiré à la fin de la session
    const r = runOrder(plan, m1, j + 1, { market: plan.type === 'CONTINUATION', expire, spread, part: c.part, abortPx: plan.abortPx });
    if (r.filled) {
      zoneUsed.add(plan.dir + '|' + plan.bosT);   // cette zone a donné son trade : il faudra une nouvelle zone
      if (r.res) {
        perDay[day] = (perDay[day] || 0) + 1; trades.push({ t: m1[r.fillIdx].t, tEnd: m1[r.endIdx].t, type: plan.type, dir: plan.dir, res: r.res, R: r3(r.R), r1: r3(r.r1), cost: r3(r.cost), rr: plan.rr, slDist: plan.slDist, slPips: r3(plan.slDist / P.spec.pip), session: ss.name });
        lastCloseT = m1[r.endIdx].t + M1;   // TP, SL ou BE : zone vaovao ihany no azo ampiasaina aorian'izay
        if (r.res === 'SL') { const dk = iso(m1[r.endIdx].t); slDay[dk] = (slDay[dk] || 0) + 1; lastSlT = m1[r.endIdx].t + M1; }
      }
      if (r.open) break; j = r.endIdx; continue;
    }
    j = r.cancel === 'cont' ? r.endIdx - 1 : r.endIdx;
  }
  return trades;
}

/** SIMULATION RÉELLE DU SOLDE : on part de sim.capital (ex. 50 $) ; pour chaque trade, lot = risque % du SOLDE COURANT / SL (1 seule position), arrondi au pas du broker,
 *  jamais sous le lot minimal (le trade est pris quand même : le risque réel peut dépasser le risque voulu). CLÔTURE PARTIELLE : possible seulement si les deux morceaux (50 % / 50 %) sont ≥ lot minimal ;
 *  sinon (ex. 0,01 lot) pas de partiel : BE seulement (0 · +3R). P/L = R réel du lot × lot × valeur ; le solde ne peut pas passer sous 0 : à 0 le compte est grillé et les trades suivants ne sont pas pris.
 *  t.R (idéal, partiel 50 %) reste inchangé pour comparer les réglages ; t.Rlot = R réellement obtenu avec ce lot. */
function pnlOf(trades, sim) {
  const part = sim.part != null ? sim.part : 0.5;
  let bal = sim.capital, peak = bal, minBal = bal, maxDD = 0, forced = 0, noSplit = 0, ruined = false, cut = trades.length;
  for (let i = 0; i < trades.length; i++) {
    const t = trades[i], per = t.slDist * sim.perLotPerPrice; if (!(per > 0)) continue;
    const want = bal * sim.riskPct / 100 / per; if (want < sim.minLot) forced++;
    let leg = Math.floor(want / sim.lotStep + 1e-9) * sim.lotStep; leg = Math.round(Math.min(sim.maxLot, Math.max(sim.minLot, leg)) * 1e6) / 1e6;
    const half = Math.floor(leg * part / sim.lotStep + 1e-9) * sim.lotStep, can = half >= sim.minLot - 1e-9 && leg - half >= sim.minLot - 1e-9, fr = can ? half / leg : 0; if (!can) noSplit++;
    const r1 = t.r1 != null ? t.r1 : 0, Rlot = (t.res === 'SL' ? -1 : t.res === 'BE' ? fr * r1 : fr * r1 + (1 - fr) * t.rr) - (t.cost || 0);
    let pnl = Rlot * leg * per; if (bal + pnl <= 0) { pnl = -bal; ruined = true; }
    t.lot = leg; t.split = can; t.Rlot = r3(Rlot); t.pnl = r3(pnl); bal = bal + pnl; t.bal = r3(bal);
    if (bal > peak) peak = bal; if (bal < minBal) minBal = bal; if (peak - bal > maxDD) maxDD = peak - bal;
    if (ruined) { cut = i + 1; break; }
  }
  const skipped = trades.length - cut; trades.length = cut;
  return { start: sim.capital, end: r3(bal), minBal: r3(minBal), maxDD: r3(maxDD), maxDDPct: peak > 0 ? Math.round(maxDD / peak * 1000) / 10 : 0, forcedMinLot: forced, noSplit, ruined, skipped, trades: cut, riskPct: sim.riskPct };
}
/** TP1 + BE = trade gagnant (winBe : TP1 atteint). TP = TP1 puis TP2 (winTp) ; BE = TP1 puis retour à l'entrée ; SL = stoppé avant TP1. rAvg = R moyen par trade. */
function statsOf(tr, weeks) {
  const n = tr.length, c = r => tr.filter(x => x.res === r).length, tp = c('TP'), be = c('BE'), sl = c('SL'), R = tr.reduce((a, x) => a + x.R, 0), pnl = tr.reduce((a, x) => a + (x.pnl || 0), 0), pc = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;
  const byType = t => { const a = tr.filter(x => x.type === t), w = a.filter(x => x.res === 'TP').length, bb = a.filter(x => x.res === 'BE').length; return { trades: a.length, tp: w, be: bb, sl: a.filter(x => x.res === 'SL').length, winBe: pc(w + bb, a.length), winTp: pc(w, a.length), rTotal: r3(a.reduce((q, x) => q + x.R, 0)), pnl: r3(a.reduce((q, x) => q + (x.pnl || 0), 0)) }; };
  return { trades: n, tp, be, sl, winBe: pc(tp + be, n), winTp: pc(tp, n), rTotal: r3(R), rAvg: n ? r3(R / n) : 0, pnl: r3(pnl), perWeek: weeks > 0 ? Math.round(n / weeks * 10) / 10 : 0, reversal: byType('REVERSAL'), continuation: byType('CONTINUATION') };
}

/** DIAGNOSTIC : où le robot gagne / perd (par session, type, sens, taille du SL, 1re / 2e moitié de la période) */
function diagOf(trades, from, to) {
  const grp = (f, keys) => { const m = new Map(); for (const t of trades) { const k = f(t); if (!m.has(k)) m.set(k, []); m.get(k).push(t); } return keys.filter(k => m.has(k)).map(k => Object.assign({ key: k }, statsOf(m.get(k), 0))); };
  const mid = from + (to - from) / 2, a = trades.filter(t => t.t < mid), b = trades.filter(t => t.t >= mid);
  const bucket = t => t.slPips < 60 ? 'SL 50–60 pips' : t.slPips < 75 ? 'SL 60–75 pips' : t.slPips < 90 ? 'SL 75–90 pips' : 'SL 90–100 pips';
  return { session: grp(t => t.session, SESSIONS.map(x => x.name)), type: grp(t => t.type, ['REVERSAL', 'CONTINUATION']), dir: grp(t => t.dir > 0 ? 'BUY' : 'SELL', ['BUY', 'SELL']), sl: grp(bucket, ['SL 50–60 pips', 'SL 60–75 pips', 'SL 75–90 pips', 'SL 90–100 pips']),
    halves: [Object.assign({ key: '1re moitié (apprentissage)' }, statsOf(a, 0)), Object.assign({ key: '2e moitié (test)' }, statsOf(b, 0))] };
}
/** une variante (un seul réglage change) sur la même période : stats + R/trade sur chaque moitié + solde final */
function variantOf(P, base, ov, sim, from, to) {
  const tr = backtest(P, Object.assign({}, base, ov, { from, to })), acc = pnlOf(tr, Object.assign({}, sim, ov.part != null ? { part: ov.part } : {})), st = statsOf(tr, 0), mid = from + (to - from) / 2;
  return { trades: st.trades, winBe: st.winBe, winTp: st.winTp, sl: st.sl, rTotal: st.rTotal, rAvg: st.rAvg, end: acc.end, ruined: acc.ruined, rAvg1: statsOf(tr.filter(t => t.t < mid), 0).rAvg, rAvg2: statsOf(tr.filter(t => t.t >= mid), 0).rAvg };
}

/** tableau par mois (UTC) : trades, TP/BE/SL, win rate, R, P/L et solde en fin de mois (après pnlOf) */
function monthsOf(trades, from, to, start) {
  const out = []; let bal = start, c = new Date(from); c = Date.UTC(c.getUTCFullYear(), c.getUTCMonth(), 1);
  while (c < to) {
    const dt = new Date(c), key = dt.toISOString().slice(0, 7), nx = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1);
    const tr = trades.filter(x => x.t >= c && x.t < nx), st = statsOf(tr, 0); if (tr.length) bal = tr[tr.length - 1].bal != null ? tr[tr.length - 1].bal : bal;
    out.push({ month: key, trades: st.trades, tp: st.tp, be: st.be, sl: st.sl, winBe: st.winBe, winTp: st.winTp, rTotal: st.rTotal, pnl: st.pnl, bal: r3(bal) }); c = nx;
  }
  return out;
}

module.exports = { swingsM5, M1, M5, PAIR_MATCH, DEF, M15, biasM15, SESSIONS, sessionAt, nextSession, pairSpec, agg, structure, legOf, prep, decide, runOrder, backtest, statsOf, pnlOf, diagOf, variantOf, monthsOf, mkPlan };
