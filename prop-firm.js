'use strict';
/**
 * PROP FIRM — règles communes à toutes les prop firms, suivi 100 % AUTOMATIQUE (solde, nom de la firme, phase et levier pris sur le compte cTrader ; rien de manuel) et vérifications.
 * AUCUNE stratégie ici : en mode PROP FIRM le robot garde exactement la même stratégie ; ce module ajoute seulement des règles de protection du compte.
 * Chaque règle a un interrupteur « on » : désactivée = jamais appliquée. Tous les montants sont dans la devise du compte.
 *  - Max Daily Loss : perte du jour (référence = début du jour prop firm) ≤ pct % du solde initial
 *  - Max Total Loss : perte totale ≤ pct % du solde initial (fixe, ou « trailing » depuis le plus haut atteint)
 *  - Objectif (Profit target) : atteint → tout fermé et robot arrêté (ou pause du jour s'il manque des jours de trading)
 *  - Consistency : le meilleur jour ≤ pct % du profit total ; avec un objectif, le robot arrête le jour à pct % de l'objectif
 *  - Jours minimum de trading
 *  - Marge de sécurité : le robot s'arrête à safetyPct % de chaque limite (jamais à 100 %)
 *  - Levier : le lot est plafonné pour que la marge requise ne dépasse jamais ce que le levier permet (levier du compte, ou levier max imposé par la firme)
 *  - Temps limite (jours) · pas de week-end (rien d'ouvert le week-end)
 *  - Risque par trade : lot calculé automatiquement selon le solde, et réduit si la marge restante est plus petite que le risque
 */
const r2 = x => Math.round(x * 100) / 100;
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clone = o => JSON.parse(JSON.stringify(o));

const DEFAULT_RULES = {
  basis: 'EQUITY',            // base de calcul : EQUITY (solde + P/L latent) ou BALANCE
  initial: 0,                 // (inutilisé) le solde initial est TOUJOURS pris automatiquement sur le compte au début du challenge
  phaseMode: 'AUTO',          // phase : AUTO (suit le compte cTrader) ou forcée à la main : '1' | '2' | '3' | 'FUNDED'
  nameOverride: '',           // nom de la prop firm : vide = nom pris sur le compte cTrader
  levOn: true,                // appliquer le plafond de levier au lot
  riskOn: true,               // appliquer « Risque par trade » PROP FIRM (sinon le risque du mode ROBOT)
  safetyOn: true,             // appliquer la marge de sécurité (sinon arrêt à 100 % de la limite)
  leverage: 0,                // levier max imposé par la firme (1:x) ; 0 = levier du compte (automatique)
  resetHourUtc: 22,           // heure (UTC) où commence un nouveau « jour » prop firm
  riskPct: 0.5,               // risque par trade (%) en mode PROP FIRM
  safetyPct: 80,              // le robot s'arrête à 80 % de chaque limite
  dailyLoss: { on: true, pct: 5 },
  totalLoss: { on: true, pct: 10, trailing: false },
  target: { on: true, pct: 10 },
  consistency: { on: false, pct: 30 },
  minDays: { on: false, n: 4 },
  maxDays: { on: false, n: 30 },   // temps limite du challenge (jours)
  weekend: { on: false }           // pas de trade ni de position ouverte le week-end
};
const newState = () => ({ phase: 1, n: 0, w: 0, l: 0, initial: null, peak: null, dayKey: null, dayStart: null, days: {}, locked: null, pausedKey: null, pausedMsg: '', startedAt: 0 });

function normRules(src, cur) {
  const r = clone(cur || DEFAULT_RULES); src = src || {};
  if (src.basis === 'EQUITY' || src.basis === 'BALANCE') r.basis = src.basis;
  if (['AUTO', '1', '2', '3', 'FUNDED'].indexOf(String(src.phaseMode)) >= 0) r.phaseMode = String(src.phaseMode);
  if (typeof src.nameOverride === 'string') r.nameOverride = src.nameOverride.trim().slice(0, 40);
  ['levOn', 'riskOn', 'safetyOn'].forEach(k => { if (src[k] !== undefined) r[k] = src[k] === true; });
  const n = (o, k, lo, hi, from) => { const v = from[k]; if (v !== undefined && v !== '' && Number.isFinite(Number(v))) o[k] = clamp(Number(v), lo, hi); };
  r.initial = 0; n(r, 'leverage', 0, 2000, src); r.leverage = Math.round(r.leverage); n(r, 'resetHourUtc', 0, 23, src); n(r, 'riskPct', 0.05, 5, src); n(r, 'safetyPct', 10, 100, src);
  r.resetHourUtc = Math.round(r.resetHourUtc);
  const sub = (k, fields) => { const s = src[k]; if (!s || typeof s !== 'object') return; if (s.on !== undefined) r[k].on = s.on === true; fields.forEach(f => n(r[k], f[0], f[1], f[2], s)); if (k === 'totalLoss' && s.trailing !== undefined) r[k].trailing = s.trailing === true; };
  sub('dailyLoss', [['pct', 0.1, 50]]); sub('totalLoss', [['pct', 0.1, 90]]); sub('target', [['pct', 0.1, 500]]); sub('consistency', [['pct', 1, 100]]); sub('minDays', [['n', 1, 365]]); sub('maxDays', [['n', 1, 365]]); if (src.weekend && typeof src.weekend === 'object' && src.weekend.on !== undefined) r.weekend.on = src.weekend.on === true; if (!r.maxDays) r.maxDays = { on: false, n: 30 }; if (!r.weekend) r.weekend = { on: false };
  r.minDays.n = Math.round(r.minDays.n); r.maxDays.n = Math.round(r.maxDays.n);
  return r;
}
function load(j) {
  const p = { mode: 'ROBOT', rules: clone(DEFAULT_RULES), st: newState() };
  if (j && typeof j === 'object') { if (j.mode === 'PROP') p.mode = 'PROP'; p.rules = normRules(j.rules, DEFAULT_RULES); if (j.st && typeof j.st === 'object') { p.st = Object.assign(newState(), j.st); if (!p.st.days || typeof p.st.days !== 'object') p.st.days = {}; } }
  if (j && typeof j === 'object') { p.accId = j.accId ? String(j.accId) : null; p.byAcc = (j.byAcc && typeof j.byAcc === 'object') ? j.byAcc : {}; } else { p.accId = null; p.byAcc = {}; }
  return p;
}
const dayKeyOf = (t, h) => new Date(t - (h || 0) * 3600000).toISOString().slice(0, 10);
/** début d'un challenge : fixe le solde initial (réglé à la main, sinon solde actuel) */
function begin(prop, balance, t) {
  const S = prop.st, R = prop.rules; S.initial = balance;   // solde initial = solde du compte cTrader au début du challenge (automatique)
   S.peak = Math.max(S.initial, balance); S.startedAt = t; S.locked = null; S.pausedKey = null; S.pausedMsg = '';
}
function reset(prop) { prop.st = newState(); }
/** phase suivante AUTOMATIQUE (après un objectif atteint) : nouveau challenge avec le solde actuel, phase + 1 */
function advance(prop) { const n = (prop.st.phase || 1) + 1; prop.st = newState(); prop.st.phase = n; }
/** phase affichée, déduite automatiquement : objectif actif → Phase N ; objectif désactivé → Funded */
const phaseLabel = prop => { const pm = prop.rules.phaseMode; if (pm === 'FUNDED') return 'Funded'; if (pm === '1' || pm === '2' || pm === '3') return 'Phase ' + pm; return prop.rules.target.on ? 'Phase ' + (prop.st.phase || 1) : 'Funded'; };
const isWeekend = t => { const d = new Date(t), w = d.getUTCDay(), h = d.getUTCHours() + d.getUTCMinutes() / 60; return w === 6 || w === 0 || (w === 5 && h >= 20.5) || (w === 1 && h < 0); };
function onTrade(prop, net, t) {
  const k = dayKeyOf(t, prop.rules.resetHourUtc), d = prop.st.days[k] || (prop.st.days[k] = { pnl: 0, trades: 0 });
  d.pnl = r2(d.pnl + net); d.trades++; prop.st.n = (prop.st.n || 0) + 1; if (net > 0) prop.st.w = (prop.st.w || 0) + 1; else if (net < 0) prop.st.l = (prop.st.l || 0) + 1;
  const keys = Object.keys(prop.st.days).sort(); while (keys.length > 120) delete prop.st.days[keys.shift()];
}

/** mesures instantanées (sans effet de bord) */
function metrics(prop, snap, t) {
  const R = prop.rules, S = prop.st, bal = snap.balance, eq = snap.equity != null ? snap.equity : bal, cur = R.basis === 'EQUITY' ? eq : bal;
  const init = S.initial > 0 ? S.initial : bal, key = dayKeyOf(t, R.resetHourUtc), dd = S.days[key], today = (dd && dd.pnl) || 0;
  const dayStart = S.dayKey === key && S.dayStart != null ? S.dayStart : cur - today, safe = R.safetyOn === false ? 1 : clamp(R.safetyPct, 10, 100) / 100;
  const m = { t, init, bal, eq, cur, key, today, dayStart, safe, todayLive: cur - dayStart, total: cur - init };
  if (R.dailyLoss.on) { const lim = init * R.dailyLoss.pct / 100, loss = Math.max(0, dayStart - cur), stopAt = lim * safe; m.dl = { lim, loss, stopAt, left: stopAt - loss, used: lim > 0 ? loss / lim : 0 }; }
  if (R.totalLoss.on) { const lim = init * R.totalLoss.pct / 100, peak = Math.max(S.peak || init, cur), ref = R.totalLoss.trailing ? peak : init, loss = Math.max(0, ref - cur), stopAt = lim * safe; m.tl = { lim, loss, stopAt, left: stopAt - loss, used: lim > 0 ? loss / lim : 0, peak, floor: ref - lim }; }
  if (R.target.on) { const amt = init * R.target.pct / 100, profit = cur - init; m.tg = { amt, profit, reached: profit >= amt, used: amt > 0 ? profit / amt : 0 }; }
  const days = Object.keys(S.days).map(k => S.days[k]), best = days.reduce((a, d) => Math.max(a, d.pnl), 0), tradedDays = days.filter(d => d.trades > 0).length, totalProfit = bal - init;
  if (R.consistency.on) { const cap = R.target.on ? R.consistency.pct / 100 * (init * R.target.pct / 100) : null; m.cs = { best, totalProfit, ratio: totalProfit > 0 ? best / totalProfit * 100 : null, cap, pct: R.consistency.pct }; }
  if (R.minDays.on) m.md = { n: R.minDays.n, done: tradedDays };
  m.tradedDays = tradedDays;
  if (R.maxDays && R.maxDays.on && S.startedAt) { const used = (t - S.startedAt) / 86400000; m.mx = { n: R.maxDays.n, used, left: R.maxDays.n - used }; }
  return m;
}
/** dépassement détecté maintenant (indépendant de l'état mémorisé) → { type: 'DAY' | 'LOCK', msg } ou null */
function breach(prop, m) {
  const R = prop.rules, pc = () => (R.safetyOn === false ? 100 : R.safetyPct) + ' % de la limite';
  if (m.mx && m.mx.left <= 0) return { type: 'LOCK', msg: 'Temps limite dépassé (' + m.mx.n + ' jours)' };
  if (R.weekend && R.weekend.on && isWeekend(m.t)) return { type: 'DAY', msg: 'Week-end : aucune position ouverte, pas de trade' };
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
  if (m.tg) rows.push({ id: 'target', label: 'Objectif · ' + phaseLabel(prop), limit: '+' + R.target.pct + ' % (' + usd(m.tg.amt) + ')', value: (m.tg.profit >= 0 ? '+' : '') + usd(m.tg.profit) + ' (' + (m.tg.profit >= 0 ? '+' : '') + pct(m.tg.profit / m.init * 100) + ')', left: m.tg.reached ? 'atteint' : usd(m.tg.amt - m.tg.profit) + ' à gagner', progress: clamp(m.tg.used, 0, 1), status: m.tg.reached ? 'DONE' : 'OK' });
  if (m.cs) rows.push({ id: 'consistency', label: 'Consistency', limit: 'meilleur jour ≤ ' + R.consistency.pct + ' % du profit total', value: m.cs.ratio == null ? 'pas encore de profit' : m.cs.ratio.toFixed(1) + ' % (meilleur jour ' + usd(m.cs.best) + ' / total ' + usd(m.cs.totalProfit) + ')', left: m.cs.cap != null ? 'plafond du jour : ' + usd(m.cs.cap * m.safe) + ' (gagné ' + usd(Math.max(0, m.todayLive)) + ')' : 'contrôle seulement (pas d’objectif)', progress: m.cs.ratio == null ? 0 : clamp(m.cs.ratio / R.consistency.pct, 0, 1), status: m.cs.ratio != null && m.cs.ratio > R.consistency.pct ? 'WARN' : 'OK' });
  if (m.md) rows.push({ id: 'minDays', label: 'Jours de trading', limit: 'minimum ' + m.md.n, value: m.md.done + ' jour(s)', left: m.md.done >= m.md.n ? 'ok' : (m.md.n - m.md.done) + ' restant(s)', progress: clamp(m.md.done / m.md.n, 0, 1), status: m.md.done >= m.md.n ? 'OK' : 'WARN' });
  if (m.mx) rows.push({ id: 'maxDays', label: 'Temps limite', limit: m.mx.n + ' jours', value: Math.floor(m.mx.used) + ' jour(s) écoulé(s)', left: Math.max(0, Math.ceil(m.mx.left)) + ' jour(s) restant(s)', progress: clamp(m.mx.used / m.mx.n, 0, 1), status: m.mx.left <= 0 ? 'STOP' : (m.mx.left <= 3 ? 'WARN' : 'OK') });
  rows.push({ id: 'lev', label: 'Levier', limit: R.levOn === false ? 'non appliqué' : R.leverage > 0 ? '1:' + R.leverage + ' (firme)' : (snap.leverage ? '1:' + snap.leverage + ' (compte, auto)' : 'compte (auto)'), value: 'lot plafonné par la marge', left: '', progress: 0, status: 'INFO' });
  rows.push({ id: 'risk', label: 'Risque par trade', limit: (R.riskOn === false ? 'risque du mode ROBOT' : R.riskPct + ' % (lot auto)'), value: R.riskOn === false ? 'non appliqué' : usd(snap.balance * R.riskPct / 100) + ' / trade', left: R.safetyOn === false ? 'sans marge de sécurité (arrêt à 100 %)' : 'marge de sécurité : arrêt à ' + R.safetyPct + ' % des limites', progress: 0, status: 'INFO' });
  return {
    name: R.nameOverride || snap.name || null, login: snap.login || null, accountId: snap.accountId || null, phase: phaseLabel(prop), leverage: R.levOn === false ? null : (R.leverage > 0 ? R.leverage : (snap.leverage || null)), leverageAuto: !(R.leverage > 0),
    started: S.initial != null, initial: r2(m.init), balance: r2(snap.balance), equity: r2(m.eq), basis: R.basis, dayStart: r2(m.dayStart), todayPnl: r2(m.todayLive), totalPnl: r2(m.total), tradedDays: m.tradedDays, peak: r2(m.tl ? m.tl.peak : Math.max(S.peak || m.init, m.cur)),
    trades: S.n || 0, wins: S.w || 0, losses: S.l || 0,
    dl: m.dl ? { loss: r2(Math.max(0, m.dl.loss)), lim: r2(m.dl.lim), used: r2(m.dl.used) } : null, tl: m.tl ? { loss: r2(Math.max(0, m.tl.loss)), lim: r2(m.tl.lim), used: r2(m.tl.used), trailing: !!R.totalLoss.trailing } : null, tg: m.tg ? { profit: r2(m.tg.profit), amt: r2(m.tg.amt), used: r2(m.tg.used), reached: !!m.tg.reached } : null,
    locked: S.locked ? S.locked.msg : null, pausedToday: S.pausedKey === m.key ? S.pausedMsg : null, block: blk ? blk.msg : null, blockType: blk ? blk.type : null, rows
  };
}
module.exports = { newState, clone, DEFAULT_RULES, normRules, load, begin, reset, advance, phaseLabel, isWeekend, onTrade, metrics, breach, blockOf, step, allowRisk, view, dayKeyOf };
