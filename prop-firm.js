'use strict';
/**
 * PROP FIRM — règles (préréglages type FTMO / FundedNext + phases), suivi AUTOMATIQUE (solde pris sur le compte cTrader, aucun solde manuel) et vérifications.
 * AUCUNE stratégie ici : en mode PROP FIRM le robot garde exactement la même stratégie ; ce module ajoute seulement des règles de protection du compte.
 * Chaque règle a un interrupteur « on » : désactivée = jamais appliquée. Tous les montants sont dans la devise du compte.
 *  - Max Daily Loss : perte du jour (référence = début du jour prop firm) ≤ pct % du solde initial
 *  - Max Total Loss : perte totale ≤ pct % du solde initial (fixe, ou « trailing » depuis le plus haut atteint)
 *  - Objectif (Profit target) : atteint → tout fermé et robot arrêté (ou pause du jour s'il manque des jours de trading)
 *  - Consistency : le meilleur jour ≤ pct % du profit total ; avec un objectif, le robot arrête le jour à pct % de l'objectif
 *  - Jours minimum de trading
 *  - Marge de sécurité : le robot s'arrête à safetyPct % de chaque limite (jamais à 100 %)
 *  - Risque par trade : lot calculé automatiquement selon le solde, et réduit si la marge restante est plus petite que le risque
 */
const r2 = x => Math.round(x * 100) / 100;
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clone = o => JSON.parse(JSON.stringify(o));

const DEFAULT_RULES = {
  basis: 'EQUITY',            // base de calcul : EQUITY (solde + P/L latent) ou BALANCE
  initial: 0,                 // (inutilisé) le solde initial est TOUJOURS pris automatiquement sur le compte au début du challenge
  preset: 'FTMO2',            // préréglage de prop firm (FTMO2, FTMO1, FUNDEDNEXT, CUSTOM)
  phase: 'CHALLENGE',         // CHALLENGE · VERIFICATION · FUNDED
  resetHourUtc: 22,           // heure (UTC) où commence un nouveau « jour » prop firm
  riskPct: 0.5,               // risque par trade (%) en mode PROP FIRM
  safetyPct: 80,              // le robot s'arrête à 80 % de chaque limite
  dailyLoss: { on: true, pct: 5 },
  totalLoss: { on: true, pct: 10, trailing: false },
  target: { on: true, pct: 10 },
  consistency: { on: false, pct: 30 },
  minDays: { on: false, n: 4 }
};
/** Préréglages de prop firms (valeurs publiques courantes — à vérifier sur le site de la firme, elles peuvent changer) */
const PHASES = ['CHALLENGE', 'VERIFICATION', 'FUNDED'];
const PRESETS = {
  FTMO2: { name: 'FTMO · 2-Step', dailyLoss: 5, totalLoss: 10, trailing: false, minDays: 4, consistency: 0, phases: { CHALLENGE: { target: 10 }, VERIFICATION: { target: 5 }, FUNDED: { target: 0 } } },
  FTMO1: { name: 'FTMO · 1-Step', dailyLoss: 3, totalLoss: 10, trailing: true, minDays: 0, consistency: 50, phases: { CHALLENGE: { target: 10 }, FUNDED: { target: 0 } } },
  FUNDEDNEXT: { name: 'FundedNext · Stellar 2-Step', dailyLoss: 5, totalLoss: 10, trailing: false, minDays: 5, consistency: 0, phases: { CHALLENGE: { target: 8 }, VERIFICATION: { target: 5 }, FUNDED: { target: 0, consistency: 40 } } },
  CUSTOM: { name: 'Personnalisé', phases: { CHALLENGE: {}, VERIFICATION: {}, FUNDED: {} } }
};
/** applique un préréglage + une phase aux règles (sans toucher au risque par trade ni à la base de calcul) */
function applyPreset(rules, key, phase) {
  const P = PRESETS[key]; if (!P || key === 'CUSTOM') return rules;
  const ph = P.phases[phase] || P.phases.CHALLENGE, cons = ph.consistency != null ? ph.consistency : P.consistency;
  rules.preset = key; rules.phase = P.phases[phase] ? phase : 'CHALLENGE';
  rules.dailyLoss = { on: true, pct: P.dailyLoss }; rules.totalLoss = { on: true, pct: P.totalLoss, trailing: !!P.trailing };
  rules.target = { on: ph.target > 0, pct: ph.target > 0 ? ph.target : rules.target.pct };
  rules.consistency = { on: cons > 0, pct: cons > 0 ? cons : rules.consistency.pct };
  rules.minDays = { on: P.minDays > 0, n: P.minDays > 0 ? P.minDays : rules.minDays.n };
  return rules;
}
/** phase suivante du préréglage (null s'il n'y en a plus) */
function nextPhase(rules) {
  const P = PRESETS[rules.preset]; if (!P) return null;
  const list = PHASES.filter(x => P.phases[x]), i = list.indexOf(rules.phase);
  return i >= 0 && i < list.length - 1 ? list[i + 1] : null;
}
const newState = () => ({ initial: null, peak: null, dayKey: null, dayStart: null, days: {}, locked: null, pausedKey: null, pausedMsg: '', startedAt: 0 });

function normRules(src, cur) {
  const r = clone(cur || DEFAULT_RULES); src = src || {};
  if (src.basis === 'EQUITY' || src.basis === 'BALANCE') r.basis = src.basis;
  if (typeof src.preset === 'string' && PRESETS[src.preset]) r.preset = src.preset;
  if (PHASES.indexOf(src.phase) >= 0) r.phase = src.phase;
  const n = (o, k, lo, hi, from) => { const v = from[k]; if (v !== undefined && v !== '' && Number.isFinite(Number(v))) o[k] = clamp(Number(v), lo, hi); };
  r.initial = 0; n(r, 'resetHourUtc', 0, 23, src); n(r, 'riskPct', 0.05, 5, src); n(r, 'safetyPct', 10, 100, src);
  r.resetHourUtc = Math.round(r.resetHourUtc);
  const sub = (k, fields) => { const s = src[k]; if (!s || typeof s !== 'object') return; if (s.on !== undefined) r[k].on = s.on === true; fields.forEach(f => n(r[k], f[0], f[1], f[2], s)); if (k === 'totalLoss' && s.trailing !== undefined) r[k].trailing = s.trailing === true; };
  sub('dailyLoss', [['pct', 0.1, 50]]); sub('totalLoss', [['pct', 0.1, 90]]); sub('target', [['pct', 0.1, 500]]); sub('consistency', [['pct', 1, 100]]); sub('minDays', [['n', 1, 365]]);
  r.minDays.n = Math.round(r.minDays.n);
  return r;
}
function load(j) {
  const p = { mode: 'ROBOT', rules: clone(DEFAULT_RULES), st: newState() };
  if (j && typeof j === 'object') { if (j.mode === 'PROP') p.mode = 'PROP'; p.rules = normRules(j.rules, DEFAULT_RULES); if (j.st && typeof j.st === 'object') { p.st = Object.assign(newState(), j.st); if (!p.st.days || typeof p.st.days !== 'object') p.st.days = {}; } }
  return p;
}
const dayKeyOf = (t, h) => new Date(t - (h || 0) * 3600000).toISOString().slice(0, 10);
/** début d'un challenge : fixe le solde initial (réglé à la main, sinon solde actuel) */
function begin(prop, balance, t) {
  const S = prop.st, R = prop.rules; S.initial = balance;   // solde initial = solde du compte cTrader au début du challenge (automatique)
   S.peak = Math.max(S.initial, balance); S.startedAt = t; S.locked = null; S.pausedKey = null; S.pausedMsg = '';
}
function reset(prop) { prop.st = newState(); }
function onTrade(prop, net, t) {
  const k = dayKeyOf(t, prop.rules.resetHourUtc), d = prop.st.days[k] || (prop.st.days[k] = { pnl: 0, trades: 0 });
  d.pnl = r2(d.pnl + net); d.trades++;
  const keys = Object.keys(prop.st.days).sort(); while (keys.length > 120) delete prop.st.days[keys.shift()];
}

/** mesures instantanées (sans effet de bord) */
function metrics(prop, snap, t) {
  const R = prop.rules, S = prop.st, bal = snap.balance, eq = snap.equity != null ? snap.equity : bal, cur = R.basis === 'EQUITY' ? eq : bal;
  const init = S.initial > 0 ? S.initial : bal, key = dayKeyOf(t, R.resetHourUtc), dd = S.days[key], today = (dd && dd.pnl) || 0;
  const dayStart = S.dayKey === key && S.dayStart != null ? S.dayStart : cur - today, safe = clamp(R.safetyPct, 10, 100) / 100;
  const m = { init, bal, eq, cur, key, today, dayStart, safe, todayLive: cur - dayStart, total: cur - init };
  if (R.dailyLoss.on) { const lim = init * R.dailyLoss.pct / 100, loss = Math.max(0, dayStart - cur), stopAt = lim * safe; m.dl = { lim, loss, stopAt, left: stopAt - loss, used: lim > 0 ? loss / lim : 0 }; }
  if (R.totalLoss.on) { const lim = init * R.totalLoss.pct / 100, peak = Math.max(S.peak || init, cur), ref = R.totalLoss.trailing ? peak : init, loss = Math.max(0, ref - cur), stopAt = lim * safe; m.tl = { lim, loss, stopAt, left: stopAt - loss, used: lim > 0 ? loss / lim : 0, peak, floor: ref - lim }; }
  if (R.target.on) { const amt = init * R.target.pct / 100, profit = cur - init; m.tg = { amt, profit, reached: profit >= amt, used: amt > 0 ? profit / amt : 0 }; }
  const days = Object.keys(S.days).map(k => S.days[k]), best = days.reduce((a, d) => Math.max(a, d.pnl), 0), tradedDays = days.filter(d => d.trades > 0).length, totalProfit = bal - init;
  if (R.consistency.on) { const cap = R.target.on ? R.consistency.pct / 100 * (init * R.target.pct / 100) : null; m.cs = { best, totalProfit, ratio: totalProfit > 0 ? best / totalProfit * 100 : null, cap, pct: R.consistency.pct }; }
  if (R.minDays.on) m.md = { n: R.minDays.n, done: tradedDays };
  m.tradedDays = tradedDays;
  return m;
}
/** dépassement détecté maintenant (indépendant de l'état mémorisé) → { type: 'DAY' | 'LOCK', msg } ou null */
function breach(prop, m) {
  const R = prop.rules, pc = () => R.safetyPct + ' % de la limite';
  if (m.tl && m.tl.loss >= m.tl.stopAt) return { type: 'LOCK', msg: 'Max Total Loss atteint (arrêt à ' + pc() + ' · perte ' + r2(m.tl.loss) + ' $)' };
  if (m.dl && m.dl.loss >= m.dl.stopAt) return { type: 'DAY', msg: 'Max Daily Loss atteint (arrêt à ' + pc() + ' · perte du jour ' + r2(m.dl.loss) + ' $)' };
  if (m.tg && m.tg.reached) { if (m.md && m.md.done < m.md.n) return { type: 'DAY', msg: 'Objectif atteint (+' + r2(m.tg.profit) + ' $) mais il manque ' + (m.md.n - m.md.done) + ' jour(s) de trading : pause du jour' }; return { type: 'LOCK', msg: 'OBJECTIF ATTEINT (+' + r2(m.tg.profit) + ' $) : tout est fermé, robot arrêté' }; }
  if (m.cs && m.cs.cap != null && m.todayLive >= m.cs.cap * m.safe) return { type: 'DAY', msg: 'Consistency : plafond de gain du jour atteint (' + r2(m.todayLive) + ' $ ≥ ' + r2(m.cs.cap * m.safe) + ' $)' };
  return null;
}
/** blocage actuel pour un NOUVEL ordre : état mémorisé (verrou / pause du jour) puis dépassement instantané */
function blockOf(prop, snap, t) {
  const S = prop.st, m = metrics(prop, snap, t);
  if (S.locked) return { type: 'LOCK', msg: S.locked.msg };
  if (S.pausedKey === m.key) return { type: 'DAY', msg: S.pausedMsg };
  return breach(prop, m);
}
/** appelée à chaque tick en mode PROP FIRM : jour, plus haut ; apply=true (robot actif) mémorise aussi la pause/verrou → { event } pour que le robot ferme tout */
function step(prop, snap, t, apply) {
  const R = prop.rules, S = prop.st; let changed = false;
  if (S.initial == null) { begin(prop, snap.balance, t); changed = true; }   // démarrage AUTOMATIQUE dès que le solde du compte est connu
  const eq = snap.equity != null ? snap.equity : snap.balance, cur = R.basis === 'EQUITY' ? eq : snap.balance, key = dayKeyOf(t, R.resetHourUtc);
  if (S.dayKey !== key) { S.dayKey = key; S.dayStart = cur - ((S.days[key] && S.days[key].pnl) || 0); if (S.pausedKey && S.pausedKey !== key) { S.pausedKey = null; S.pausedMsg = ''; } if (!S.days[key]) S.days[key] = { pnl: 0, trades: 0 }; changed = true; }
  if (cur > (S.peak || 0)) { S.peak = cur; changed = true; }
  if (!apply || S.locked || S.pausedKey === key) return { changed };
  const b = breach(prop, metrics(prop, snap, t));
  if (!b) return { changed };
  if (b.type === 'LOCK') S.locked = { msg: b.msg, t }; else { S.pausedKey = key; S.pausedMsg = b.msg; }
  return { changed: true, event: b };
}
/** marge de risque restante (devise du compte) pour un nouveau trade, ou null si aucune limite active */
function allowRisk(prop, snap, t) {
  const m = metrics(prop, snap, t), a = [];
  if (m.dl) a.push(m.dl.left); if (m.tl) a.push(m.tl.left);
  return a.length ? Math.max(0, Math.min.apply(null, a)) : null;
}

/** vue pour le site : lignes du tableau des règles + résumé */
function view(prop, snap, t) {
  const R = prop.rules, S = prop.st, m = metrics(prop, snap, t), blk = blockOf(prop, snap, t), usd = x => (x < 0 ? '−' : '') + '$' + Math.abs(r2(x)).toFixed(2), pct = x => (x >= 0 ? '' : '−') + Math.abs(x).toFixed(2) + ' %';
  const st = (used, stopFrac, hardStop) => hardStop ? 'STOP' : (used >= stopFrac * 0.75 ? 'WARN' : 'OK');
  const rows = [];
  if (m.dl) rows.push({ id: 'dailyLoss', label: 'Max Daily Loss', limit: R.dailyLoss.pct + ' % (' + usd(m.dl.lim) + ')', value: (m.dl.loss > 0 ? '−' : '') + '$' + r2(m.dl.loss).toFixed(2) + ' (' + pct(m.dl.loss / m.init * 100) + ')', left: usd(Math.max(0, m.dl.left)) + ' avant l’arrêt', progress: clamp(m.dl.used, 0, 1), status: st(m.dl.used, m.safe, m.dl.loss >= m.dl.stopAt) });
  if (m.tl) rows.push({ id: 'totalLoss', label: 'Max Total Loss' + (R.totalLoss.trailing ? ' (trailing)' : ''), limit: R.totalLoss.pct + ' % (' + usd(m.tl.lim) + ')', value: (m.tl.loss > 0 ? '−' : '') + '$' + r2(m.tl.loss).toFixed(2) + ' (' + pct(m.tl.loss / m.init * 100) + ')', left: usd(Math.max(0, m.tl.left)) + ' avant l’arrêt', progress: clamp(m.tl.used, 0, 1), status: st(m.tl.used, m.safe, m.tl.loss >= m.tl.stopAt) });
  if (m.tg) rows.push({ id: 'target', label: 'Objectif · ' + (R.phase === 'VERIFICATION' ? 'Verification' : R.phase === 'FUNDED' ? 'Funded' : 'Challenge'), limit: '+' + R.target.pct + ' % (' + usd(m.tg.amt) + ')', value: (m.tg.profit >= 0 ? '+' : '') + usd(m.tg.profit) + ' (' + (m.tg.profit >= 0 ? '+' : '') + pct(m.tg.profit / m.init * 100) + ')', left: m.tg.reached ? 'atteint' : usd(m.tg.amt - m.tg.profit) + ' à gagner', progress: clamp(m.tg.used, 0, 1), status: m.tg.reached ? 'DONE' : 'OK' });
  if (m.cs) rows.push({ id: 'consistency', label: 'Consistency', limit: 'meilleur jour ≤ ' + R.consistency.pct + ' % du profit total', value: m.cs.ratio == null ? 'pas encore de profit' : m.cs.ratio.toFixed(1) + ' % (meilleur jour ' + usd(m.cs.best) + ' / total ' + usd(m.cs.totalProfit) + ')', left: m.cs.cap != null ? 'plafond du jour : ' + usd(m.cs.cap * m.safe) + ' (gagné ' + usd(Math.max(0, m.todayLive)) + ')' : 'contrôle seulement (pas d’objectif)', progress: m.cs.ratio == null ? 0 : clamp(m.cs.ratio / R.consistency.pct, 0, 1), status: m.cs.ratio != null && m.cs.ratio > R.consistency.pct ? 'WARN' : 'OK' });
  if (m.md) rows.push({ id: 'minDays', label: 'Jours de trading', limit: 'minimum ' + m.md.n, value: m.md.done + ' jour(s)', left: m.md.done >= m.md.n ? 'ok' : (m.md.n - m.md.done) + ' restant(s)', progress: clamp(m.md.done / m.md.n, 0, 1), status: m.md.done >= m.md.n ? 'OK' : 'WARN' });
  rows.push({ id: 'risk', label: 'Risque par trade', limit: R.riskPct + ' % (lot auto)', value: usd(snap.balance * R.riskPct / 100) + ' / trade', left: 'marge de sécurité : arrêt à ' + R.safetyPct + ' % des limites', progress: 0, status: 'INFO' });
  return {
    preset: R.preset, presetName: (PRESETS[R.preset] || {}).name || R.preset, phase: R.phase, nextPhase: nextPhase(R),
    started: S.initial != null, initial: r2(m.init), balance: r2(snap.balance), equity: r2(m.eq), basis: R.basis, dayStart: r2(m.dayStart), todayPnl: r2(m.todayLive), totalPnl: r2(m.total), tradedDays: m.tradedDays, peak: r2(m.tl ? m.tl.peak : Math.max(S.peak || m.init, m.cur)),
    locked: S.locked ? S.locked.msg : null, pausedToday: S.pausedKey === m.key ? S.pausedMsg : null, block: blk ? blk.msg : null, blockType: blk ? blk.type : null, rows
  };
}
module.exports = { PRESETS, PHASES, applyPreset, nextPhase, DEFAULT_RULES, normRules, load, begin, reset, onTrade, metrics, breach, blockOf, step, allowRisk, view, dayKeyOf };
