'use strict';
/**
 * SCALP M5 → M1 — robot cTrader (XAUUSD seulement).
 * M5 : cassure du dernier swing (clôture) + OB M5 · M1 : OB M1 dans l'OB M5 (REVERSAL) ou cassure High/Low M1 (CONTINUATION).
 * 2 positions par setup (même entrée, même SL, lot COMPLET sur chaque position — pas de partial) : RR 2 → TP1 1R / TP2 2R · RR 3 → TP1 1,5R / TP2 3R. TP1 touché → position 2 à BE. TP1 + BE = gagnant.
 * Ordres envoyés pour de vrai (utiliser un compte DEMO pour tester). Aucun profit n'est garanti.
 * L'API (/api/smc/*) est conservée : status, active, config, cancel, close-all, emergency, reset-stats, backtest.
 */
const fs = require('fs');
const path = require('path');
const { PT } = require('./ctrader/client');
const E = require('./scalp-engine');

const LABEL = 'ARESSCALP';
const PAIRS = ['XAUUSD'];
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r2 = x => Math.round(x * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DEFAULTS = { symbols: PAIRS.slice(), aliases: {}, mode: 'ALL', rr: 2, entryAt: 'PROX', session: true, slMinPips: 50, slMaxPips: 70, maxAgeH: 4, expireMin: 120, risk: 1, maxDailyLossPct: 3, maxTradesPerDay: 3, btDays: 30, btCapital: 1000, btRisk: 1 };
const STATE_LABEL = { SCAN: 'ANALYSE', PENDING: 'ORDRE LIMIT EN ATTENTE DE REMPLISSAGE', OPEN: 'TRADE OUVERT', BE: 'BE ACTIF (trade protégé)' };

class UserScalp {
  constructor({ userId, dataRoot, manager }) {
    this.userId = userId; this.manager = manager; this.file = path.join(dataRoot, 'scalp-' + userId + '.json');
    this.active = false; this.config = JSON.parse(JSON.stringify(DEFAULTS)); this.btRows = null; this.btAt = 0; this.btMeta = null;
    this.ph = {}; this.stats = { bySymbol: {} }; this.history = []; this.counts = {}; this.skip = {}; this.logs = [];
    this.day = { date: null, startBalance: null, pnl: 0 }; this.live = { positions: [], orders: [], at: 0 };
    this.busy = false; this.lastRef = 0; this.jobs = {}; this._client = null; this.v = 2;
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.v = j.v || 1; this.active = j.active === true; Object.assign(this.config, j.config || {}); ['btRows', 'btAt', 'btMeta', 'stats', 'history', 'counts', 'skip', 'day'].forEach(k => { if (j[k] !== undefined) this[k] = j[k]; }); } catch (e) { /* premier démarrage */ }
    this.config.symbols = PAIRS.slice();   // Gold seulement
    if (this.v < 2) {   // migration : Gold seul, 3 trades/jour, London + New York ; ancien backtest (avec EURUSD) effacé
      this.config.session = true; this.config.maxTradesPerDay = 3; this.btRows = null; this.btAt = 0; this.btMeta = null;
      const g = (this.stats.bySymbol || {}).XAUUSD || { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 };
      this.stats = { bySymbol: { XAUUSD: g }, trades: g.trades || 0, tp: g.tp || 0, be: g.be || 0, sl: g.sl || 0, pnl: g.pnl || 0 };
      this.history = (this.history || []).filter(h => h.symbol === 'XAUUSD'); this.v = 2; this.save();
    }
    if (this.v < 3) {   // v3 : SL 5–7 $, 2 positions (TP1 + TP2, BE après TP1) → anciens réglages / backtest / stats effacés (autre définition du win)
      this.config.slMinPips = 50; this.config.slMaxPips = 70; if (Number(this.config.rr) !== 3) this.config.rr = 2; delete this.config.beRatio;
      this.btRows = null; this.btAt = 0; this.btMeta = null; this.stats = { bySymbol: {} }; this.history = []; this.v = 3; this.save();
    }
  }
  now() { return Date.now(); }
  log(m) { this.logs.unshift({ t: new Date().toISOString(), msg: String(m).slice(0, 240) }); if (this.logs.length > 120) this.logs.length = 120; }
  save() { try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify({ v: this.v, active: this.active, config: this.config, btRows: this.btRows, btAt: this.btAt, btMeta: this.btMeta, stats: this.stats, history: this.history.slice(0, 300), counts: this.counts, skip: this.skip, day: this.day })); } catch (e) { /* ignore */ } }
  sess() { try { return this.manager.session(this.userId); } catch (e) { return null; } }
  connected() { const s = this.sess(); return !!(s && s.status === 'CONNECTED' && s.client && s.client.ready && s.accountId); }
  dayKey() { return new Date(this.now()).toISOString().slice(0, 10); }
  setActive(on) { this.active = on === true; this.log(this.active ? 'robot ACTIVÉ' : 'robot ARRÊTÉ (les trades ouverts restent protégés par leur SL/TP)'); this.save(); return { ok: true, active: this.active }; }
  setConfig(src) {
    const c = this.config; src = src || {};
    const n = (k, lo, hi) => { if (src[k] !== undefined && src[k] !== '' && Number.isFinite(Number(src[k]))) c[k] = clamp(Number(src[k]), lo, hi); };
    if ([2, 3].indexOf(Number(src.rr)) >= 0) c.rr = Number(src.rr);
    n('slMinPips', 5, 500); n('slMaxPips', 10, 1000); n('maxAgeH', 0.5, 12); n('expireMin', 5, 600); n('risk', 0.1, 10); n('maxDailyLossPct', 0.5, 50); n('maxTradesPerDay', 1, 50);
    n('btDays', 3, 90); n('btCapital', 5, 1000000); n('btRisk', 0.1, 10);
    if (c.slMaxPips < c.slMinPips) c.slMaxPips = c.slMinPips;
    if (typeof src.session === 'boolean') c.session = src.session;
    if (['ALL', 'REVERSAL', 'CONTINUATION'].indexOf(src.mode) >= 0) c.mode = src.mode;
    if (['PROX', 'MID'].indexOf(src.entryAt) >= 0) c.entryAt = src.entryAt;
    if (src.aliases && typeof src.aliases === 'object') PAIRS.forEach(k => { if (typeof src.aliases[k] === 'string') c.aliases[k] = norm(src.aliases[k]); });
    this.save(); return { ok: true, config: c };
  }
  resetStats() { this.stats = { bySymbol: {} }; this.history = []; this.counts = {}; this.save(); return { ok: true }; }
  decCfg() { const c = this.config; return { mode: c.mode, rr: c.rr, entryAt: c.entryAt, session: c.session, slMinPips: c.slMinPips, slMaxPips: c.slMaxPips, maxAgeH: c.maxAgeH, expireMin: c.expireMin, maxPerDay: c.maxTradesPerDay }; }

  resolve(want) {
    const s = this.sess(), specs = (s && s.specs) || {}, a = this.config.aliases[want]; if (a && specs[a]) return a;
    return Object.keys(specs).find(k => E.PAIR_MATCH[want].test(k)) || null;
  }
  attach() {
    const s = this.sess(); if (!s || !s.client || this._client === s.client) return; this._client = s.client;
    s.client.on('message', m => { try { if (m && m.payloadType === PT.EXECUTION_EVENT) this.onExec(m.payload || {}); } catch (e) { this.log('exec : ' + (e && e.message)); } });
  }
  onExec(p) {
    const d = p.deal, pos = p.position; if (!d || !d.closePositionDetail || !pos || !pos.tradeData || pos.tradeData.label !== LABEL) return;
    const m = /^(.*)-([12])$/.exec(String(pos.tradeData.comment || '')); if (!m) return;
    const id = m[1], n = Number(m[2]), sym = Object.keys(this.ph).find(k => this.ph[k].id === id); if (!sym) return;
    const st = this.ph[sym], c = d.closePositionDetail, s = this.sess(), md = c.moneyDigits != null ? Number(c.moneyDigits) : (s && s.moneyDigits != null ? Number(s.moneyDigits) : 2);
    const net = (Number(c.grossProfit) + Number(c.swap || 0) + Number(c.commission || 0) + Number(c.pnlConversionFee || 0)) / Math.pow(10, md);
    st.realized = r2((st.realized || 0) + net);
    st.parts = st.parts || {}; const pt = st.parts[n] || (st.parts[n] = { net: 0, px: null }); pt.net = r2(pt.net + net); pt.px = Number(d.executionPrice) || pt.px;   // résultat PAR position (1 = TP1, 2 = TP2)
    if (pos.positionStatus === 2 || pos.positionStatus === 'POSITION_STATUS_CLOSED') st.gotClose = (st.gotClose || 0) + 1;
  }
  async refresh() {
    const s = this.sess(), rec = await s.client.request(PT.RECONCILE_REQ, { ctidTraderAccountId: s.accountId });
    const positions = (rec.payload.position || []).filter(p => p && p.tradeData && p.tradeData.label === LABEL && (p.positionStatus === 1 || p.positionStatus === 'POSITION_STATUS_OPEN' || p.positionStatus == null))
      .map(p => ({ id: String(p.positionId), comment: String(p.tradeData.comment || ''), volume: Number(p.tradeData.volume), price: Number(p.price), tp: Number(p.takeProfit) || null, sl: Number(p.stopLoss) || null }));
    const orders = (rec.payload.order || []).filter(o => o && o.tradeData && o.tradeData.label === LABEL).map(o => ({ id: String(o.orderId), comment: String(o.tradeData.comment || '') }));
    this.live = { positions, orders, at: this.now() };
  }
  quote(name) { const s = this.sess(), sp = s && s.specs && s.specs[name], q = sp && s.quotes && s.quotes[String(sp.symbolId)]; return (!q || !(q.bid > 0) || !(q.ask > 0)) ? null : q; }
  unitsPerLot(sp) { return Math.max(1e-9, sp.lotSize / 100); }
  /** lot automatique de CHAQUE position (2 positions par setup, lot complet, pas de partial) : risque % / distance du SL ; si le lot minimal dépasse le risque, le robot PREND le trade et affiche le risque réel (par position) */
  sizing(sp, name, bal, riskPct, slDist) {
    const s = this.sess(), rate = s._quoteToDeposit(name); if (!(rate > 0)) return null;
    const step = sp.lotStep || 0.01, min = sp.minLot || 0.01, max = sp.maxLot || 1e9, per = slDist * this.unitsPerLot(sp) * rate;
    const want = (bal * riskPct / 100) / per, lots = clamp(Math.max(min, Math.floor(want / step + 1e-9) * step), min, max);
    const risk$ = lots * per; return { lots: Math.round(lots * 1e6) / 1e6, risk$: r2(risk$), realPct: r2(bal > 0 ? risk$ / bal * 100 : 0), minLotForced: want < min };
  }
  /** M1 des 2 derniers jours (fermées uniquement) ; le M5 est agrégé depuis le M1 */
  async bars(name) {
    const s = this.sess(), t = this.now();
    const m1 = (await s.fetchHistory(name, 1, t - 2 * 86400000, t)).filter(b => b.t + E.M1 <= t);
    return { m1, m5: E.agg(m1, E.M5, t) };
  }
  gate(sym) {
    const c = this.config, s = this.sess();
    if ((this.counts[sym + '|' + this.dayKey()] || 0) >= c.maxTradesPerDay) return c.maxTradesPerDay + ' trade(s) / jour déjà pris sur ' + sym;
    if (c.maxDailyLossPct > 0 && this.day.startBalance > 0 && -(this.day.pnl || 0) >= this.day.startBalance * c.maxDailyLossPct / 100) return 'pause : perte du jour atteinte';
    if (!(num(s.balance, 0) > 0)) return 'solde inconnu';
    return null;
  }

  async scan(sym, name, t) {
    const st = this.ph[sym], d = await this.bars(name);
    if (d.m1.length < 400) { st.info = 'historique insuffisant (marché fermé ?)'; st.stage = { n: -1, label: 'HISTORIQUE INSUFFISANT', detail: '' }; return; }
    const last = d.m1[d.m1.length - 1]; if (t - (last.t + E.M1) > 10 * 60000) { st.info = 'marché fermé (pas de bougie récente)'; st.stage = { n: -1, label: 'MARCHÉ FERMÉ', detail: '' }; st.setup = null; return; }
    const P = E.prep(sym, d.m5, d.m1, { maxAgeH: this.config.maxAgeH }), j = d.m1.length - 1, r = E.decide(P, j, this.decCfg());
    st.price = r.price; st.stage = r.stage; st.setup = r.setup; st.info = r.reason;
    if (st.phase === 'PENDING' && st.planObj) { const v = E.stillValid(P, st.planObj, j); if (!v.ok) await this.cancelPending(sym, v.reason); return; }
    if (st.phase !== 'SCAN' || !this.active) return;
    const plan = r.plan; if (!plan) return;
    if (this.skip[plan.id]) { st.info = 'setup déjà traité'; return; }
    await this.place(sym, name, plan, t);
  }
  async place(sym, name, plan, t) {
    const st = this.ph[sym], s = this.sess(), sp = s.specs[name], q = this.quote(name), S = plan.dir > 0, why = this.gate(sym);
    if (why) { st.info = why; return; }
    if (!q) { st.info = 'pas de prix'; return; }
    const bal = num(s.balance, 0), sz = this.sizing(sp, name, bal, this.config.risk, plan.slDist);
    if (!sz) { st.info = 'conversion de devise indisponible'; return; }
    const id = 'S' + sym.slice(0, 3) + t.toString(36), px = x => Number(Number(x).toFixed(sp.digits)); let vol = s._volume(sp, sz.lots); if (sp.maxVolume > 0) vol = Math.min(vol, sp.maxVolume);
    const market = plan.type === 'CONTINUATION', expire = t + this.config.expireMin * 60000;
    if (!market && (S ? q.ask <= plan.entry : q.bid >= plan.entry)) { st.info = 'prix déjà au niveau de l’entrée'; this.skip[plan.id] = true; return; }
    Object.assign(st, { id, planId: plan.id, planObj: plan, type: plan.type, dir: S ? 'BUY' : 'SELL', entry: px(plan.entry), sl: px(plan.sl), tp1: px(plan.tp1), tp2: px(plan.tp2), halfAt: px(plan.tp1), rr: plan.rr, slDist: plan.slDist, tp1Dist: plan.tp1Dist, tp2Dist: plan.tp2Dist, lots: sz.lots, risk$: sz.risk$, riskPct: this.config.risk, realRiskPct: sz.realPct, minLotForced: sz.minLotForced, volume: vol, realized: 0, parts: {}, gotClose: 0, beDone: false, seenP1: false, closing: null, phase: 'PENDING', sentAt: t });
    this.skip[plan.id] = true;   // un setup n'est tenté qu'une seule fois
    const base = { ctidTraderAccountId: s.accountId, symbolId: sp.symbolId, tradeSide: S ? 1 : 2, volume: vol, label: LABEL };
    const legs = [{ n: 1, tp: st.tp1, dist: plan.tp1Dist }, { n: 2, tp: st.tp2, dist: plan.tp2Dist }]; let sent = 0;   // position 1 → TP1 · position 2 → TP2
    try {
      for (const lg of legs) {
        const o = Object.assign({}, base, { comment: id + '-' + lg.n });
        if (market) await s.client.request(PT.NEW_ORDER_REQ, Object.assign(o, { orderType: 1, relativeStopLoss: s._grid(sp, plan.slDist), relativeTakeProfit: s._grid(sp, lg.dist) }));
        else await s.client.request(PT.NEW_ORDER_REQ, Object.assign(o, { orderType: 2, limitPrice: st.entry, stopLoss: st.sl, takeProfit: lg.tp, timeInForce: 1, expirationTimestamp: expire }));
        sent++;
      }
      st.info = market ? 'continuation : 2 entrées marché envoyées' : '2 ordres limit placés sur OB M1';
      this.log(`${sym} : ${plan.type} ${st.dir} ${market ? 'MARCHÉ' : 'LIMIT ' + st.entry} · SL ${st.sl} · TP1 ${st.tp1} (1:${plan.rr / 2}) · TP2 ${st.tp2} (1:${plan.rr}) · 2 positions × ${sz.lots} lot · risque ${sz.realPct} % par position${sz.minLotForced ? ' (lot minimal : risque plus élevé que prévu)' : ''}`);
    } catch (er) {
      this.log(sym + ' : ordre ' + (sent + 1) + ' refusé : ' + (er && er.message));
      if (!sent) { st.phase = 'SCAN'; st.info = 'ordre refusé'; } else st.info = 'ordre 2 refusé : position 1 seule';
    }
    this.save();
  }
  async cancelPending(sym, why) {
    const st = this.ph[sym], s = this.sess(); await this.refresh().catch(() => {});
    for (const o of this.live.orders.filter(x => x.comment.indexOf(st.id + '-') === 0)) {
      try { await s.cancelOrder(o.id); } catch (e) { this.log(sym + ' : annulation impossible (' + (e && e.message) + ')'); return false; }
    }
    this.log(sym + ' : ordres retirés · ' + why);
    st.phase = 'SCAN'; st.info = 'retiré : ' + why; st.planObj = null; this.save(); return true;
  }
  /** bouton « Annuler » du site : ordres en attente -> retirés ; trades ouverts -> fermés au marché */
  async cancel(sym) {
    sym = String(sym || '').toUpperCase(); const st = this.ph[sym]; if (!st) return { ok: false, error: 'paire inconnue' };
    await this.refresh().catch(() => {});
    if (st.phase === 'PENDING') return { ok: await this.cancelPending(sym, 'annulé par l’utilisateur') };
    if (st.phase === 'OPEN' || st.phase === 'BE') {
      const ps = this.live.positions.filter(x => x.comment.indexOf(st.id + '-') === 0); if (!ps.length) return { ok: false, error: 'position introuvable' };
      st.closing = 'MANUEL'; const s = this.sess();
      for (const o of this.live.orders.filter(x => x.comment.indexOf(st.id + '-') === 0)) { try { await s.cancelOrder(o.id); } catch (e) { /* ignore */ } }
      for (const p of ps) await this.closePos(p);
      return { ok: true };
    }
    return { ok: false, error: 'rien à annuler' };
  }
  async closePos(p) { const s = this.sess(); try { await s.client.request(PT.CLOSE_POSITION_REQ, { ctidTraderAccountId: s.accountId, positionId: Number(p.id), volume: p.volume }); return true; } catch (e) { this.log('clôture ' + p.id + ' : ' + (e && e.message)); return false; } }
  /** TP1 touché : la position 2 passe à BE (SL = son prix d'entrée), son TP2 reste en place */
  async amendBE(sym, p) {
    const st = this.ph[sym], s = this.sess(), sp = s.specs[st.name || ''] || s.specs[this.resolve(sym)];
    try { await s.client.request(PT.AMEND_POSITION_SLTP_REQ, { ctidTraderAccountId: s.accountId, positionId: Number(p.id), stopLoss: Number(p.price.toFixed(sp.digits)), takeProfit: p.tp || st.tp2 }); return true; }
    catch (e) { this.log(sym + ' : BE impossible : ' + (e && e.message)); return false; }
  }
  async manage(sym) {
    const st = this.ph[sym], t = this.now(), L = this.live, S = st.dir === 'BUY', q = this.quote(st.name || this.resolve(sym) || '');
    const pick = (arr, n) => arr.find(x => x.comment === st.id + '-' + n);
    const p1 = pick(L.positions, 1), p2 = pick(L.positions, 2), o1 = pick(L.orders, 1), o2 = pick(L.orders, 2), any = !!(p1 || p2 || o1 || o2), first = p1 || p2;
    if (st.phase === 'PENDING') {
      if (first) {
        st.phase = 'OPEN'; st.openedAt = t; st.fill = first.price;
        if (st.type === 'CONTINUATION') st.entry = first.price;
        const k = sym + '|' + this.dayKey(); this.counts[k] = (this.counts[k] || 0) + 1; st.info = 'trade ouvert (2 positions)'; this.log(`${sym} : ${st.dir} ouvert @ ${first.price}`); this.save(); return;
      }
      if (!any && t - st.sentAt > 8000) { st.phase = 'SCAN'; st.info = 'ordres expirés / annulés'; st.planObj = null; this.save(); return; }
      if (any && q && st.halfAt != null && (S ? q.bid >= st.halfAt : q.ask <= st.halfAt)) await this.cancelPending(sym, 'le prix est arrivé à TP1 sans remplir les ordres');
      return;
    }
    if (st.phase !== 'OPEN' && st.phase !== 'BE') return;
    if (!any) { if ((st.gotClose || 0) < 2 && t - (st.lastSeen || t) < 4000) return; return this.finish(sym); }
    if (p1 || p2) st.lastSeen = t;
    if (p1) st.seenP1 = true;
    // TP1 touché (prix arrivé à TP1, ou position 1 déjà fermée) → position 2 à BE
    if (!st.beDone && p2 && !st.busyBe && t - (st.beTry || 0) > 5000) {
      const reached = q && st.tp1 != null && (S ? q.bid >= st.tp1 : q.ask <= st.tp1);
      if (reached || (st.seenP1 && !p1)) {
        st.busyBe = true; st.beTry = t;
        try { if (await this.amendBE(sym, p2)) { st.beDone = true; st.phase = 'BE'; st.info = 'TP1 touché : position 2 à BE (SL à l’entrée)'; this.log(sym + ' : TP1 touché → position 2 à BE'); this.save(); } } finally { st.busyBe = false; }
      }
    }
  }
  /** résultat : 'TP2' = TP1 + TP2 · 'TP1BE' = TP1 + BE (gagnant) · 'SL' = SL avant TP1 */
  finish(sym) {
    const st = this.ph[sym], net = r2(st.realized || 0), tol = 0.15 * (st.slDist || 0), P1 = (st.parts || {})[1], P2 = (st.parts || {})[2];
    const near = (pt, lvl) => !!(pt && pt.px != null && lvl != null && Math.abs(pt.px - lvl) <= tol);
    let res; if (st.closing) res = 'MANUEL'; else if (near(P2, st.tp2)) res = 'TP2'; else if (st.beDone || near(P1, st.tp1) || (P1 && P1.net > 0)) res = 'TP1BE'; else res = 'SL';
    const S = this.stats, SY = S.bySymbol[sym] || (S.bySymbol[sym] = { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 });
    [S, SY].forEach(x => { x.trades = (x.trades || 0) + 1; x.pnl = r2((x.pnl || 0) + net); if (res === 'TP2') x.tp = (x.tp || 0) + 1; else if (res === 'TP1BE') x.be = (x.be || 0) + 1; else if (res === 'SL') x.sl = (x.sl || 0) + 1; });
    this.day.pnl = r2((this.day.pnl || 0) + net);
    this.history.unshift({ symbol: sym, type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp1: st.tp1, tp2: st.tp2, rr: st.rr, lots: st.lots, openedAt: st.openedAt, closedAt: this.now(), res, pnl: net });
    this.log(`${sym} : clôturé → ${res === 'TP2' ? 'TP1 + TP2' : res === 'TP1BE' ? 'TP1 + BE' : res} ${net >= 0 ? '+' : ''}${net} $`);
    this.ph[sym] = { phase: 'SCAN', info: 'en attente du prochain setup', name: st.name }; this.save();
  }
  async tick() {
    if (this.busy) return; this.busy = true;
    try {
      if (!this.connected()) return;
      this.attach(); const s = this.sess(), t = this.now(), dk = this.dayKey();
      if (this.day.date !== dk) { this.day = { date: dk, startBalance: num(s.balance, null), pnl: 0 }; this.save(); }
      if (t - this.lastRef >= 2000) { this.lastRef = t; await this.refresh(); }
      const names = {};
      for (const sym of this.config.symbols) {
        const name = this.resolve(sym), st = this.ph[sym] || (this.ph[sym] = { phase: 'SCAN', info: 'démarrage' });
        if (!name) { st.phase = 'SCAN'; st.info = 'symbole introuvable chez le broker'; st.name = null; continue; }
        names[sym] = name; st.name = name;
        if (st.phase === 'PENDING' || st.phase === 'OPEN' || st.phase === 'BE') await this.manage(sym);
      }
      const slot = Math.floor(t / 60000), due = t - slot * 60000 >= 3000;   // 3 s après chaque clôture M1
      for (const sym of Object.keys(names)) {
        const st = this.ph[sym]; if (!due || st.slot === slot) continue;
        if (st.phase === 'OPEN' || st.phase === 'BE') continue;
        st.slot = slot; try { await this.scan(sym, names[sym], t); } catch (e) { st.info = 'analyse : ' + String(e && e.message || e).slice(0, 100); }
      }
    } finally { this.busy = false; }
  }
  async closeAll(reason) {
    await this.refresh().catch(() => {}); const s = this.sess();
    for (const p of this.live.positions) { const base = String(p.comment).replace(/-[12]$/, ''), k = Object.keys(this.ph).find(x => this.ph[x].id === base); if (k) this.ph[k].closing = 'MANUEL'; await this.closePos(p); }
    for (const o of this.live.orders) { try { await s.cancelOrder(o.id); } catch (e) { /* ignore */ } }
    Object.keys(this.ph).forEach(k => { if (this.ph[k].phase === 'PENDING') { this.ph[k].phase = 'SCAN'; this.ph[k].info = 'annulé : ' + (reason || 'arrêt'); } });
    this.save(); return { ok: true };
  }
  runningJob() { return Object.values(this.jobs).some(j => j.status === 'run'); }
  status() {
    const s = this.sess(), c = this.connected(), SY = this.stats.bySymbol, cfg = this.config;
    const pairs = cfg.symbols.map(sym => {
      const st = this.ph[sym] || { phase: 'SCAN', info: '' }, y = SY[sym] || { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 }, live = st.phase === 'PENDING' || st.phase === 'OPEN' || st.phase === 'BE';
      const stg = st.stage || { n: -1, label: 'ANALYSE', detail: '' };
      return { symbol: sym, broker: st.name || null, phase: st.phase, state: st.phase === 'SCAN' ? stg.label : (st.phase === 'PENDING' && st.type === 'CONTINUATION' ? 'CONTINUATION · ENTRÉE EN COURS' : (STATE_LABEL[st.phase] || st.phase)), stage: stg, info: st.phase === 'SCAN' ? (stg.detail || st.info || '') : (st.info || ''), price: st.price || null,
        setup: st.setup ? { dir: st.setup.dir === 1 ? 'BUY' : 'SELL', level: st.setup.level, ob5: st.setup.ob5, touched: st.setup.touched } : null,
        trade: live ? { type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp1: st.tp1, tp2: st.tp2, rr: st.rr, lots: st.lots, risk$: st.risk$, riskPct: st.riskPct, realRiskPct: st.realRiskPct, minLotForced: !!st.minLotForced, beDone: !!st.beDone } : null, cancellable: live,
        today: this.counts[sym + '|' + this.dayKey()] || 0,
        stats: { trades: y.trades, tp: y.tp, be: y.be, sl: y.sl, win: y.trades ? Math.round((y.tp + y.be) / y.trades * 1000) / 10 : 0, pnl: y.pnl } };
    });
    const S = this.stats, tot = { trades: S.trades || 0, tp: S.tp || 0, be: S.be || 0, sl: S.sl || 0, pnl: S.pnl || 0 }; tot.win = tot.trades ? Math.round((tot.tp + tot.be) / tot.trades * 1000) / 10 : 0;
    const job = Object.values(this.jobs).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
    return { ok: true, active: this.active, connected: c, state: !c ? 'CTRADER NON CONNECTÉ' : this.active ? 'ROBOT ACTIF' : 'ARRÊTÉ', balance: c ? num(s.balance, null) : null, config: cfg, dayPnl: this.day.pnl || 0, backtestAt: this.btAt, btMeta: this.btMeta || null, pairs, total: tot, history: this.history.slice(0, 50), logs: this.logs.slice(0, 40), job: job ? { id: job.id, status: job.status, progress: job.progress, msg: job.msg, error: job.error } : null, rows: this.btRows };
  }

  /* ---------- backtest (données M1 réelles du broker) : trades, win % (TP1+BE et TP1+TP2), SL, P/L, REVERSAL vs CONTINUATION ---------- */
  backtestStart(P) {
    if (!this.connected()) throw new Error('cTrader non connecté');
    if (this.runningJob()) throw new Error('un backtest est déjà en cours');
    const s = this.sess(), id = 'bt' + this.now().toString(36), days = clamp(Math.round(num(P && P.days, this.config.btDays)), 3, 90);
    const capital = clamp(num(P && P.capital, this.config.btCapital), 5, 1000000), riskPct = clamp(num(P && P.risk, this.config.btRisk), 0.1, 10);
    const job = this.jobs[id] = { id, status: 'run', progress: 0, msg: 'démarrage', days, startedAt: this.now(), result: null, error: null };
    Object.keys(this.jobs).slice(0, -3).forEach(k => delete this.jobs[k]);
    (async () => {
      try {
        const syms = this.config.symbols, to = this.now(), from = to - days * 86400000, weeks = (to - from) / (7 * 86400000), prep = {}, sim = {}, c = this.config;
        for (let i = 0; i < syms.length; i++) {
          const sym = syms[i], name = this.resolve(sym); if (!name) throw new Error('symbole introuvable chez le broker : ' + sym);
          const m1 = (await s.fetchHistory(name, 1, from - 86400000, to, f => { job.progress = 0.7 * (i + f) / syms.length; job.msg = sym + ' : historique M1'; })).filter(b => b.t + E.M1 <= to);
          if (m1.length < 2000) throw new Error('historique M1 trop court pour ' + sym + ' (' + m1.length + ' bougies)');
          prep[sym] = E.prep(sym, E.agg(m1, E.M5, to), m1, { maxAgeH: c.maxAgeH });
          const sp = s.specs[name], rate = s._quoteToDeposit(name) || 1;
          sim[sym] = { capital, riskPct, perLotPerPrice: this.unitsPerLot(sp) * rate, minLot: sp.minLot || 0.01, lotStep: sp.lotStep || 0.01, maxLot: sp.maxLot || 1e9 };
        }
        const rrs = [2, 3], modes = ['ALL', 'REVERSAL', 'CONTINUATION'], rows = []; let k = 0; const total = rrs.length * modes.length;
        for (const rr of rrs) for (const mode of modes) {
          job.msg = 'simulation ' + mode + ' · RR 1:' + rr; await sleep(5);
          let all = []; const per = {};
          for (const sym of syms) {
            const tr = E.backtest(prep[sym], Object.assign({}, this.decCfg(), { mode, rr, from, to })); E.pnlOf(tr, sim[sym]); all = all.concat(tr); per[sym] = E.statsOf(tr, weeks);
          }
          rows.push({ mode, rr, total: E.statsOf(all, weeks), per }); k++; job.progress = 0.7 + 0.3 * k / total;
        }
        rows.sort((a, b) => b.total.pnl - a.total.pnl);
        this.btRows = rows; this.btAt = this.now(); this.btMeta = { days, capital, risk: riskPct, slMinPips: c.slMinPips, slMaxPips: c.slMaxPips, entryAt: c.entryAt, session: c.session, maxPerDay: c.maxTradesPerDay };
        job.result = { rows, meta: this.btMeta };
        job.status = 'done'; job.progress = 1; job.msg = 'terminé · ' + days + ' jours';
        this.log('backtest terminé : ' + days + ' jours'); this.save();
      } catch (e) { job.status = 'error'; job.error = String(e && e.message || e).slice(0, 200); this.log('backtest : ' + job.error); }
    })();
    return { ok: true, id };
  }
  backtestGet(id) { const j = this.jobs[id]; return j ? Object.assign({ ok: true }, j) : { ok: false, error: 'backtest introuvable' }; }
}

module.exports = function createSmc({ manager, dataRoot }) {
  const users = new Map();
  const get = uid => { if (!users.has(uid)) users.set(uid, new UserScalp({ userId: uid, dataRoot, manager })); return users.get(uid); };
  const emergencyStop = async uid => { const u = get(uid); u.active = false; u.save(); try { await u.closeAll('ARRÊT D\'URGENCE'); } catch (e) { /* ignore */ } return { ok: true }; };
  return {
    get, emergencyStop,
    tickAll: async () => { for (const u of users.values()) await u.tick(); },
    start: ids => {
      const all = new Set(ids || []);
      try { fs.readdirSync(dataRoot).forEach(f => { const m = /^scalp-([A-Za-z0-9_-]+)\.json$/.exec(f); if (m) all.add(m[1]); }); } catch (e) { /* premier démarrage */ }
      all.forEach(id => get(id));
    },
    emergencyStopAll: async () => { for (const id of Array.from(users.keys())) await emergencyStop(id); return { ok: true }; }
  };
};
module.exports.DEFAULTS = DEFAULTS;
