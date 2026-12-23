'use strict';
/**
 * JOURNAL TRADE — lit automatiquement le compte cTrader (LECTURE SEULE) :
 *   solde / equity, positions ouvertes, trades fermés (deals), ordres (pour savoir si la clôture est un TP ou un SL).
 * Un « trade » = une position entièrement fermée (les clôtures partielles sont regroupées).
 * Sauvegarde des réglages : fichier local + Supabase (même table et même clé qu'avant).
 */
const fs = require('fs');
const path = require('path');
const { PT } = require('./ctrader/client');
const store = require('./supabase-store');
const PF = require('./prop-firm');

const REQ = { DEALS: 2133, ORDERS: 2175, SYMBOL_BY_ID: PT.SYMBOL_BY_ID_REQ };
const DAY = 86400000, WEEK = 7 * DAY;
const r2 = x => Math.round(x * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isSell = s => s === 2 || s === 'SELL';
const isSlTp = t => t === 4 || t === 'STOP_LOSS_TAKE_PROFIT';

/** TP, SL ou MANUEL, d'après l'ordre qui a fermé la position */
function closeKind(order, px) {
  if (!order || !isSlTp(order.orderType)) return 'MANUEL';
  const tp = Number(order.limitPrice) || null, sl = Number(order.stopPrice) || null;
  if (tp && sl) return Math.abs(px - tp) <= Math.abs(px - sl) ? 'TP' : 'SL';
  return tp ? 'TP' : sl ? 'SL' : 'MANUEL';
}

class Journal {
  constructor({ userId, dataRoot, manager }) {
    this.userId = userId; this.manager = manager; this.key = 'prop__' + userId;
    this.file = path.join(dataRoot, 'prop-' + userId + '.json');
    this.prop = PF.load(null); this.savedAt = 0; this.dirty = false; this.ready = !store.enabled();
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.prop = PF.load(j.prop); this.savedAt = j.savedAt || 0; } catch (e) { /* premier démarrage */ }
    this.resetCache(); this.busy = false; this.lastSync = 0; this.lastPos = 0;
    if (store.enabled()) this.hydrate();
  }
  resetCache() { this.deals = new Map(); this.orders = new Map(); this.lots = {}; this.positions = []; this.from = null; this.syncedTo = 0; this.synced = false; this.error = ''; this.gen = (this.gen || 0) + 1; }
  async hydrate() {
    const done = setTimeout(() => { this.ready = true; }, 12000);
    try {
      const r = await store.load(this.key);
      if (r && !this.dirty && (r.savedAt || 0) >= this.savedAt) { this.prop = PF.load(r.prop); this.savedAt = r.savedAt || 0; }
    } catch (e) { console.error('[journal] Supabase :', e && e.message); }
    clearTimeout(done); this.ready = true;
  }
  save() {
    this.dirty = true; this.savedAt = Date.now(); this.prop.journal = true;
    const data = { prop: this.prop, savedAt: this.savedAt };
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(data)); } catch (e) { /* ignore */ }
    if (store.enabled()) store.save(this.key, data).catch(e => console.error('[journal] Supabase :', e && e.message));
  }
  now() { return Date.now(); }
  sess() { return this.manager.session(this.userId); }
  connected() { const s = this.sess(); return !!(s && s.status === 'CONNECTED' && s.client && s.client.ready && s.accountId); }

  setProp(src) {
    const before = this.prop.rules.initial;
    this.prop.rules = PF.normRules(src, this.prop.rules);
    const S = this.prop.st; S.locked = null; S.pausedKey = null; S.pausedMsg = ''; S.peak = null;
    if (this.prop.rules.initial > 0) S.initial = this.prop.rules.initial;
    else if (before > 0) S.initial = null;   // retour en automatique
    this.resetCache(); this.lastSync = 0; this.save(); return { ok: true, rules: this.prop.rules };
  }
  /** nouveau challenge : solde initial et date de début repris automatiquement */
  propReset() {
    this.prop.rules.initial = 0; this.prop.rules.startDate = '';
    this.prop.st = PF.newState(); this.resetCache(); this.lastSync = 0; this.save(); return { ok: true };
  }
  /** chaque compte cTrader garde ses propres réglages */
  followAccount(id) {
    const P = this.prop; if (P.accId === id) return;
    const prev = P.accId;
    if (prev) {
      P.byAcc[prev] = { rules: PF.clone(P.rules), st: PF.clone(P.st) };
      if (P.byAcc[id]) { const l = PF.load({ rules: P.byAcc[id].rules, st: P.byAcc[id].st, journal: true }); P.rules = l.rules; P.st = l.st; }
      else { P.st = PF.newState(); P.rules.initial = 0; P.rules.startDate = ''; }
      this.resetCache(); this.lastSync = 0;
    }
    P.accId = id; this.save();
  }
  startTime() {
    const R = this.prop.rules, S = this.prop.st, t = this.now();
    if (!S.startedAt && !R.startDate) { S.startedAt = t; this.save(); }
    const from = R.startDate ? Date.parse(R.startDate + 'T00:00:00Z') : S.startedAt;
    if (R.startDate) S.startedAt = from;
    return Math.max(from, t - 365 * DAY);
  }
  /** liste cTrader sur une période : découpée en deux si la réponse est incomplète */
  async range(type, field, a, b) {
    const s = this.sess(), r = await s.client.request(type, { ctidTraderAccountId: s.accountId, fromTimestamp: Math.floor(a), toTimestamp: Math.floor(b) });
    await sleep(250);
    const list = r.payload[field] || [];
    if (!r.payload.hasMore || b - a <= 60000) return list;
    const m = Math.floor((a + b) / 2);
    return (await this.range(type, field, a, m)).concat(await this.range(type, field, m, b));
  }
  async sync() {
    const gen = this.gen, t = this.now(), from = this.startTime();
    let a = this.synced ? Math.max(from, this.syncedTo - DAY) : from;
    const deals = [], orders = [];
    while (a < t) {
      const b = Math.min(a + WEEK, t);
      deals.push(...await this.range(REQ.DEALS, 'deal', a, b));
      orders.push(...await this.range(REQ.ORDERS, 'order', a, b));
      a = b;
    }
    const ids = [...new Set(deals.map(d => String(d.symbolId)))].filter(id => !this.lots[id]);
    if (ids.length) {
      const s = this.sess(), r = await s.client.request(REQ.SYMBOL_BY_ID, { ctidTraderAccountId: s.accountId, symbolId: ids.map(Number) });
      for (const x of (r.payload.symbol || [])) this.lots[String(x.symbolId)] = Number(x.lotSize) || 0;
    }
    if (gen !== this.gen) return;   // réglages ou compte changés pendant la lecture
    deals.forEach(d => this.deals.set(String(d.dealId), d));
    orders.forEach(o => this.orders.set(String(o.orderId), o));
    this.from = from; this.syncedTo = t; this.synced = true;
  }
  async refreshPositions() {
    const s = this.sess(), r = await s.client.request(PT.RECONCILE_REQ, { ctidTraderAccountId: s.accountId });
    this.positions = (r.payload.position || []).filter(p => p && p.tradeData && (p.positionStatus === 1 || p.positionStatus === 'POSITION_STATUS_OPEN' || p.positionStatus == null));
  }
  async tick() {
    if (this.busy || !this.ready) return; this.busy = true;
    try {
      if (!this.connected()) return;
      const s = this.sess(), t = this.now();
      this.followAccount(String(s.accountId));
      if (t - this.lastPos >= 5000) { this.lastPos = t; await this.refreshPositions(); }
      if (t - this.lastSync >= 10000) { this.lastSync = t; await this.sync(); }
      this.error = '';
    } catch (e) { this.error = String((e && e.message) || e).slice(0, 200); console.error('[journal]', this.error); }
    finally { this.busy = false; }
  }
  symbolName(id) { const l = this.sess().light.get(String(id)); return l ? l.symbolName : String(id); }
  /** regroupe les clôtures par position */
  build() {
    const s = this.sess(), open = new Set(this.positions.map(p => String(p.positionId))), pos = new Map(), days = {};
    const hour = this.prop.rules.resetHourUtc; let peak = 0;
    const day = k => days[k] || (days[k] = { pnl: 0, trades: 0 });
    const closes = [...this.deals.values()].filter(d => d.closePositionDetail && Number(d.executionTimestamp) >= this.from).sort((a, b) => Number(a.executionTimestamp) - Number(b.executionTimestamp));
    for (const d of closes) {
      const c = d.closePositionDetail, md = Math.pow(10, c.moneyDigits != null ? Number(c.moneyDigits) : s.moneyDigits);
      const net = (Number(c.grossProfit) + Number(c.swap || 0) + Number(c.commission || 0) + Number(c.pnlConversionFee || 0)) / md;
      const id = String(d.positionId), t = Number(d.executionTimestamp), px = Number(d.executionPrice), vol = Number(c.closedVolume || d.filledVolume || 0);
      const x = pos.get(id) || { id, symbol: this.symbolName(d.symbolId), dir: isSell(d.tradeSide) ? 'BUY' : 'SELL', entry: Number(c.entryPrice), vol: 0, pxVol: 0, lotSize: this.lots[String(d.symbolId)], pnl: 0, kinds: [], closedAt: 0 };
      x.vol += vol; x.pxVol += px * vol; x.pnl += net; x.closedAt = t; x.kinds.push(closeKind(this.orders.get(String(d.orderId)), px)); pos.set(id, x);
      day(PF.dayKeyOf(t, hour)).pnl += net;
      if (Number(c.balance) / md > peak) peak = Number(c.balance) / md;
    }
    const trades = [...pos.values()].filter(x => !open.has(x.id)).map(x => {
      day(PF.dayKeyOf(x.closedAt, hour)).trades++;
      return { symbol: x.symbol, dir: x.dir, entry: x.entry, exit: x.vol ? x.pxVol / x.vol : null, lots: x.lotSize ? Math.round(x.vol / x.lotSize * 100) / 100 : null, pnl: r2(x.pnl), res: x.kinds.includes('TP') ? 'TP' : x.kinds[x.kinds.length - 1], closedAt: x.closedAt };
    }).sort((a, b) => b.closedAt - a.closedAt);
    const sum = closes.length ? Object.keys(days).reduce((a, k) => a + days[k].pnl, 0) : 0;
    return { trades, days, peak, sum };
  }
  stats(list) {
    const n = f => list.filter(f).length, o = { trades: list.length, tp: n(x => x.res === 'TP'), sl: n(x => x.res === 'SL'), manual: n(x => x.res === 'MANUEL'), wins: n(x => x.pnl > 0), losses: n(x => x.pnl < 0), pnl: r2(list.reduce((a, x) => a + x.pnl, 0)) };
    o.winRate = o.wins + o.losses ? Math.round(o.wins / (o.wins + o.losses) * 1000) / 10 : null;
    return o;
  }
  status() {
    const s = this.sess(), c = this.connected(), R = this.prop.rules;
    const out = { ok: true, connected: c, state: c ? 'CONNECTÉ' : 'CTRADER NON CONNECTÉ', error: this.error, rules: R, ready: false, name: R.nameOverride || null, login: null, view: null, stats: null, today: null, pairs: [], history: [], open: [] };
    if (!c) return out;
    const a = s.accounts.find(x => String(x.ctidTraderAccountId) === String(s.accountId));
    out.name = R.nameOverride || (a && a.brokerTitleShort) || s.brokerNameTr || null;
    out.login = (a && a.traderLogin) || null;
    if (!this.synced || !(s.balance > 0) || s.equity == null) return out;
    const b = this.build(), S = this.prop.st;
    if (R.initial > 0) S.initial = R.initial;
    else if (R.startDate) S.initial = s.balance - b.sum;   // solde à la date de début, reconstitué depuis les trades
    else if (!(S.initial > 0)) { S.initial = s.balance - b.sum; this.save(); }
    if (b.peak > (S.peak || 0)) S.peak = b.peak;
    const v = PF.view(this.prop, { balance: s.balance, equity: s.equity }, b.days, this.now());
    if (v.changed) this.save();
    const key = PF.dayKeyOf(this.now(), R.resetHourUtc), today = b.trades.filter(x => PF.dayKeyOf(x.closedAt, R.resetHourUtc) === key);
    const by = {}; b.trades.forEach(x => (by[x.symbol] || (by[x.symbol] = [])).push(x));
    out.ready = true; out.view = v.view; out.stats = this.stats(b.trades); out.today = this.stats(today);
    out.pairs = Object.keys(by).sort().map(k => Object.assign({ symbol: k }, this.stats(by[k])));
    out.history = b.trades.slice(0, 100);
    out.open = this.positions.map(p => ({ symbol: this.symbolName(p.tradeData.symbolId), dir: isSell(p.tradeData.tradeSide) ? 'SELL' : 'BUY', entry: Number(p.price), sl: Number(p.stopLoss) || null, tp: Number(p.takeProfit) || null, pnl: s.unrealized[String(p.positionId)] != null ? r2(s.unrealized[String(p.positionId)]) : null }));
    return out;
  }
}
module.exports = { Journal, closeKind };
