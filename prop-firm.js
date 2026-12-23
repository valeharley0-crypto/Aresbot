'use strict';
/**
 * PROP FIRM — règles réglées à la main, suivi automatique pour le JOURNAL.
 * Aucune action sur le compte : ce module calcule seulement ce qui reste avant la perte maximale, le gain du jour, l'objectif…
 * Chaque règle a un interrupteur « on ». Tous les montants sont dans la devise du compte.
 */
const r2 = x => Math.round(x * 100) / 100;
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clone = o => JSON.parse(JSON.stringify(o));

const DEFAULT_RULES = {
  nameOverride: '',           // nom de la prop firm (vide = nom du broker du compte cTrader)
  phase: '1',                 // '1' | '2' | '3' | 'FUNDED'
  initial: 0,                 // solde initial du challenge ; 0 = automatique
  startDate: '',              // date de début du challenge (AAAA-MM-JJ) ; vide = première connexion au journal
  basis: 'EQUITY',            // EQUITY (solde + P/L latent) ou BALANCE
  resetHourUtc: 22,           // heure (UTC) où commence un nouveau « jour » prop firm
  dailyLoss: { on: true, pct: 5 },
  totalLoss: { on: true, pct: 10, trailing: false },
  target: { on: true, pct: 10 },
  consistency: { on: false, pct: 30 },
  minDays: { on: false, n: 4 },
  maxDays: { on: false, n: 30 }
};
const newState = () => ({ initial: null, peak: null, startedAt: 0, locked: null, pausedKey: null, pausedMsg: '' });

function normRules(src, cur) {
  const r = clone(cur || DEFAULT_RULES); src = src || {};
  if (src.basis === 'EQUITY' || src.basis === 'BALANCE') r.basis = src.basis;
  if (['1', '2', '3', 'FUNDED'].indexOf(String(src.phase)) >= 0) r.phase = String(src.phase);
  if (typeof src.nameOverride === 'string') r.nameOverride = src.nameOverride.trim().slice(0, 40);
  if (typeof src.startDate === 'string') r.startDate = /^\d{4}-\d{2}-\d{2}$/.test(src.startDate) && !isNaN(Date.parse(src.startDate)) ? src.startDate : '';
  const n = (o, k, lo, hi, from) => { const v = from[k]; if (v !== undefined && v !== '' && Number.isFinite(Number(v))) o[k] = clamp(Number(v), lo, hi); };
  n(r, 'initial', 0, 100000000, src); n(r, 'resetHourUtc', 0, 23, src); r.resetHourUtc = Math.round(r.resetHourUtc);
  const sub = (k, fields) => { const s = src[k]; if (!s || typeof s !== 'object') return; if (s.on !== undefined) r[k].on = s.on === true; fields.forEach(f => n(r[k], f[0], f[1], f[2], s)); if (k === 'totalLoss' && s.trailing !== undefined) r[k].trailing = s.trailing === true; };
  sub('dailyLoss', [['pct', 0.1, 50]]); sub('totalLoss', [['pct', 0.1, 90]]); sub('target', [['pct', 0.1, 500]]); sub('consistency', [['pct', 1, 100]]); sub('minDays', [['n', 1, 365]]); sub('maxDays', [['n', 1, 365]]);
  r.minDays.n = Math.round(r.minDays.n); r.maxDays.n = Math.round(r.maxDays.n);
  return r;
}
/** relit l'état sauvegardé (accepte aussi l'ancien format : règles, solde initial et date de début sont conservés) */
function load(j) {
  const p = { rules: clone(DEFAULT_RULES), st: newState(), accId: null, byAcc: {} };
  if (!j || typeof j !== 'object') return p;
  p.rules = normRules(j.rules, DEFAULT_RULES);
  const st = j.st || {};
  p.st.initial = Number(st.initial) > 0 ? Number(st.initial) : null;
  p.st.peak = Number(st.peak) > 0 ? Number(st.peak) : null;
  p.st.startedAt = Number(st.startedAt) || 0;
  if (j.journal) { p.st.locked = st.locked || null; p.st.pausedKey = st.pausedKey || null; p.st.pausedMsg = st.pausedMsg || ''; }
  p.journal = true;
  p.accId = j.accId ? String(j.accId) : null;
  p.byAcc = j.byAcc && typeof j.byAcc === 'object' ? j.byAcc : {};
  return p;
}
const dayKeyOf = (t, h) => new Date(t - (h || 0) * 3600000).toISOString().slice(0, 10);
const phaseLabel = rules => (rules.phase === 'FUNDED' ? 'Funded' : 'Phase ' + rules.phase);

/** snap = { balance, equity } · days = { 'AAAA-MM-JJ': { pnl, trades } } (trades fermés) */
function view(prop, snap, days, t) {
  const R = prop.rules, S = prop.st, bal = snap.balance, eq = snap.equity != null ? snap.equity : bal, cur = R.basis === 'EQUITY' ? eq : bal;
  const key = dayKeyOf(t, R.resetHourUtc), todayPnl = (days[key] && days[key].pnl) || 0, init = S.initial > 0 ? S.initial : bal;
  const dayStart = bal - todayPnl, peak = Math.max(S.peak || init, init, cur); S.peak = peak;
  const usd = x => (x < 0 ? '−' : '') + '$' + Math.abs(r2(x)).toFixed(2), pct = x => (x < 0 ? '−' : '') + Math.abs(x).toFixed(2) + ' %';
  const st = (used, hard) => (hard ? 'STOP' : used >= 0.75 ? 'WARN' : 'OK');
  const rows = []; let dl = null, tl = null, tg = null;
  const lossRow = (id, label, p, ref) => {
    const lim = init * p / 100, loss = Math.max(0, ref - cur), left = Math.max(0, lim - (ref - cur)), used = lim > 0 ? loss / lim : 0;
    rows.push({ id, label, limit: p + ' % (' + usd(lim) + ')', value: (loss > 0 ? '−' : '') + '$' + loss.toFixed(2) + ' (' + pct(loss / init * 100) + ')', left: usd(left), progress: clamp(used, 0, 1), status: st(used, loss >= lim) });
    return { lim: r2(lim), loss: r2(loss), left: r2(left), used: r2(used), hit: loss >= lim };
  };
  if (R.dailyLoss.on) dl = lossRow('dailyLoss', 'Max Daily Loss', R.dailyLoss.pct, dayStart);
  if (R.totalLoss.on) tl = lossRow('totalLoss', 'Max Total Loss' + (R.totalLoss.trailing ? ' (trailing)' : ''), R.totalLoss.pct, R.totalLoss.trailing ? peak : init);
  // un dépassement vu une fois reste affiché (jusqu'au prochain jour pour le daily, jusqu'à réinitialisation pour le total)
  let changed = false;
  if (tl && tl.hit && !S.locked) { S.locked = 'Max Total Loss dépassé (perte ' + usd(tl.loss) + ')'; changed = true; }
  if (S.pausedKey && S.pausedKey !== key) { S.pausedKey = null; S.pausedMsg = ''; changed = true; }
  if (dl && dl.hit && !S.pausedKey) { S.pausedKey = key; S.pausedMsg = 'Max Daily Loss dépassé aujourd’hui (perte ' + usd(dl.loss) + ')'; changed = true; }
  const profit = cur - init;
  if (R.target.on) {
    const amt = init * R.target.pct / 100, reached = profit >= amt, used = amt > 0 ? profit / amt : 0;
    tg = { amt: r2(amt), profit: r2(profit), used: r2(used), reached };
    rows.push({ id: 'target', label: 'Objectif · ' + phaseLabel(R), limit: '+' + R.target.pct + ' % (' + usd(amt) + ')', value: (profit >= 0 ? '+' : '') + usd(profit) + ' (' + (profit >= 0 ? '+' : '') + pct(profit / init * 100) + ')', left: reached ? 'atteint' : usd(amt - profit) + ' à gagner', progress: clamp(used, 0, 1), status: reached ? 'DONE' : 'OK' });
  }
  const list = Object.keys(days).map(k => days[k]), tradedDays = list.filter(d => d.trades > 0).length;
  if (R.consistency.on) {
    const best = list.reduce((a, d) => Math.max(a, d.pnl), 0), total = bal - init, ratio = total > 0 ? best / total * 100 : null;
    rows.push({ id: 'consistency', label: 'Consistency', limit: 'meilleur jour ≤ ' + R.consistency.pct + ' % du profit total', value: ratio == null ? 'pas encore de profit' : ratio.toFixed(1) + ' % (meilleur jour ' + usd(best) + ' / total ' + usd(total) + ')', left: '', progress: ratio == null ? 0 : clamp(ratio / R.consistency.pct, 0, 1), status: ratio != null && ratio > R.consistency.pct ? 'WARN' : 'OK' });
  }
  if (R.minDays.on) rows.push({ id: 'minDays', label: 'Jours de trading', limit: 'minimum ' + R.minDays.n, value: tradedDays + ' jour(s)', left: tradedDays >= R.minDays.n ? 'ok' : (R.minDays.n - tradedDays) + ' restant(s)', progress: clamp(tradedDays / R.minDays.n, 0, 1), status: tradedDays >= R.minDays.n ? 'OK' : 'WARN' });
  if (R.maxDays.on && S.startedAt) {
    const used = (t - S.startedAt) / 86400000, left = R.maxDays.n - used;
    rows.push({ id: 'maxDays', label: 'Temps limite', limit: R.maxDays.n + ' jours', value: Math.floor(used) + ' jour(s) écoulé(s)', left: Math.max(0, Math.ceil(left)) + ' jour(s) restant(s)', progress: clamp(used / R.maxDays.n, 0, 1), status: left <= 0 ? 'STOP' : left <= 3 ? 'WARN' : 'OK' });
  }
  return { changed, view: {
    phase: phaseLabel(R), initial: r2(init), balance: r2(bal), equity: r2(eq), dayStart: r2(dayStart), todayPnl: r2(todayPnl), floating: r2(eq - bal), totalPnl: r2(profit), tradedDays,
    dl, tl, tg, locked: S.locked, pausedToday: S.pausedKey === key ? S.pausedMsg : null, rows
  } };
}
module.exports = { DEFAULT_RULES, newState, clone, normRules, load, view, dayKeyOf, phaseLabel };
