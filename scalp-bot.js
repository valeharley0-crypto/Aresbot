'use strict';
/**
 * SCALP M5 → M1 — robot cTrader (XAUUSD uniquement · London 07–12 h + New York 13–18 h UTC).
 * M5 : High/Low MAJEURS cassés par CLÔTURE (BOS) + OB M5. OB touché → Entry OB (OB M1, ordre limit) ; OB non touché → Entry continuation (cassure High/Low M1, marché).
 * UN trade par zone (après TP ou SL, on attend une AUTRE zone) · pause jusqu'au lendemain après 2 trades gagnants dans la journée · pas d'autre limite de trades.
 * Gestion : 2 POSITIONS par setup, risque 1 % chacune — Position 1 : TP1 = RR/2 (1:1 ou 1:1.5) · Position 2 : TP2 = RR 1:2 (liquidité M1 devant) ou RR 1:3 (sinon), choisi automatiquement. Dès que TP1 est touché → BE sur la position 2. TP1 + BE = gagnant.
 * Ordres envoyés pour de vrai (utiliser un compte DEMO pour tester). Aucun profit n'est garanti.
 * L'API (/api/smc/*) est conservée : status, active, config, cancel, close-all, emergency, reset-stats, backtest.
 */
const fs = require('fs');
const path = require('path');
const { PT } = require('./ctrader/client');
const E = require('./scalp-engine');

const LABEL = 'ARESSCALP';
const PAIRS = ['XAUUSD'];   // Gold uniquement
const MAX_WINS_PER_DAY = 2;  // pause jusqu'au lendemain après 2 trades gagnants (TP1+BE ou TP1+TP2)
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r2 = x => Math.round(x * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FIXED = { symbols: PAIRS.slice(), entryAt: 'PROX', slMinPips: 50, slMaxPips: 100, maxAgeH: 4, expireMin: 120, maxWinsPerDay: MAX_WINS_PER_DAY };   // règles fixes, aucun réglage
const DEFAULTS = Object.assign({ aliases: {}, risk: 1, maxDailyLossPct: 3, btDays: 30, btCapital: 1000, btRisk: 1 }, FIXED);
const STATE_LABEL = { SCAN: 'ANALYSE', PENDING: 'ENTRY OB · ORDRES LIMIT EN ATTENTE DE REMPLISSAGE', OPEN: '2 POSITIONS OUVERTES', BE: 'TP1 ATTEINT · BE ACTIF (position 2)' };

class UserScalp {
  constructor({ userId, dataRoot, manager }) {
    this.userId = userId; this.manager = manager; this.file = path.join(dataRoot, 'scalp-' + userId + '.json');
    this.active = false; this.config = JSON.parse(JSON.stringify(DEFAULTS)); this.btRows = null; this.btAt = 0; this.btMeta = null;
    this.ph = {}; this.stats = { bySymbol: {} }; this.history = []; this.counts = {}; this.skip = {}; this.zoneDone = {}; this.logs = [];
    this.day = { date: null, startBalance: null, pnl: 0, wins: 0 }; this.live = { positions: [], orders: [], at: 0 };
    this.busy = false; this.lastRef = 0; this.jobs = {}; this._client = null;
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.active = j.active === true; Object.assign(this.config, j.config || {}); ['btRows', 'btAt', 'btMeta', 'stats', 'history', 'counts', 'skip', 'zoneDone', 'day'].forEach(k => { if (j[k] !== undefined) this[k] = j[k]; }); } catch (e) { /* premier démarrage */ }
    Object.assign(this.config, FIXED); ['mode', 'session', 'beRatio', 'rr', 'tp1Rr', 'maxTradesPerDay', 'structure'].forEach(k => delete this.config[k]);   // Gold seul · 2 trades/jour · règles fixes, même si un ancien fichier d'état contient autre chose
  }
  now() { return Date.now(); }
  log(m) { this.logs.unshift({ t: new Date().toISOString(), msg: String(m).slice(0, 240) }); if (this.logs.length > 120) this.logs.length = 120; }
  save() { try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify({ active: this.active, config: this.config, btRows: this.btRows, btAt: this.btAt, btMeta: this.btMeta, stats: this.stats, history: this.history.slice(0, 300), counts: this.counts, skip: this.skip, zoneDone: this.zoneDone, day: this.day })); } catch (e) { /* ignore */ } }
  sess() { try { return this.manager.session(this.userId); } catch (e) { return null; } }
  connected() { const s = this.sess(); return !!(s && s.status === 'CONNECTED' && s.client && s.client.ready && s.accountId); }
  dayKey() { return new Date(this.now()).toISOString().slice(0, 10); }
  setActive(on) { this.active = on === true; this.log(this.active ? 'robot ACTIVÉ' : 'robot ARRÊTÉ (les trades ouverts restent protégés par leur SL/TP)'); this.save(); return { ok: true, active: this.active }; }
  setConfig(src) {
    const c = this.config; src = src || {};
    const n = (k, lo, hi) => { if (src[k] !== undefined && src[k] !== '' && Number.isFinite(Number(src[k]))) c[k] = clamp(Number(src[k]), lo, hi); };
    n('risk', 0.1, 10); n('maxDailyLossPct', 0.5, 50); n('btDays', 3, 365); n('btCapital', 5, 1000000); n('btRisk', 0.1, 10);
    if (src.aliases && typeof src.aliases === 'object') PAIRS.forEach(k => { if (typeof src.aliases[k] === 'string') c.aliases[k] = norm(src.aliases[k]); });
    Object.assign(c, FIXED); this.save(); return { ok: true, config: c };
  }
  resetStats() { this.stats = { bySymbol: {} }; this.history = []; this.counts = {}; this.save(); return { ok: true }; }
  decCfg() { const c = this.config; return { entryAt: c.entryAt, slMinPips: c.slMinPips, slMaxPips: c.slMaxPips, maxAgeH: c.maxAgeH, expireMin: c.expireMin, maxWinsPerDay: c.maxWinsPerDay }; }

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
    const cm = String(pos.tradeData.comment || ''), leg = cm.slice(-1), id = cm.slice(0, -1), sym = Object.keys(this.ph).find(k => this.ph[k].id === id); if (!sym) return;
    const st = this.ph[sym], c = d.closePositionDetail, s = this.sess(), md = c.moneyDigits != null ? Number(c.moneyDigits) : (s && s.moneyDigits != null ? Number(s.moneyDigits) : 2), gross = Number(c.grossProfit);
    st.realized = r2((st.realized || 0) + (gross + Number(c.swap || 0) + Number(c.commission || 0) + Number(c.pnlConversionFee || 0)) / Math.pow(10, md));
    if (leg === 'A' && gross > 0) st.tp1Hit = true;                     // position A fermée en gain = TP1 touché
    if (leg === 'B') st.bClose = Number(d.executionPrice) || st.bClose;
    st.gotClose = true;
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
  /** lot automatique (risque % / distance du SL) ; si le lot minimal dépasse le risque, le robot PREND le trade et affiche le risque réel */
  sizing(sp, name, bal, riskPct, slDist) {
    const s = this.sess(), rate = s._quoteToDeposit(name); if (!(rate > 0)) return null;
    const step = sp.lotStep || 0.01, min = sp.minLot || 0.01, max = sp.maxLot || 1e9, per = slDist * this.unitsPerLot(sp) * rate;
    const want = (bal * riskPct / 100) / per, lots = clamp(Math.max(min, Math.floor(want / step + 1e-9) * step), min, max);
    const risk$ = lots * per; return { lots: Math.round(lots * 1e6) / 1e6, risk$: r2(risk$), realPct: r2(bal > 0 ? risk$ / bal * 100 : 0), minLotForced: want < min };
  }
  /** M1 des 3 derniers jours (fermées uniquement) ; le M5 est agrégé depuis le M1 */
  async bars(name) {
    const s = this.sess(), t = this.now();
    const m1 = (await s.fetchHistory(name, 1, t - 3 * 86400000, t)).filter(b => b.t + E.M1 <= t);
    return { m1, m5: E.agg(m1, E.M5, t) };
  }
  gate(sym) {
    const c = this.config, s = this.sess();
    if ((this.day.wins || 0) >= c.maxWinsPerDay) return c.maxWinsPerDay + ' trades gagnants aujourd’hui : pause jusqu’à demain';
    if (!E.sessionOf(this.now())) return 'hors session (London 07–12 h · New York 13–18 h UTC)';
    if (c.maxDailyLossPct > 0 && this.day.startBalance > 0 && -(this.day.pnl || 0) >= this.day.startBalance * c.maxDailyLossPct / 100) return 'pause : perte du jour atteinte';
    if (!(num(s.balance, 0) > 0)) return 'solde inconnu';
    return null;
  }

  async scan(sym, name, t) {
    const st = this.ph[sym], d = await this.bars(name);
    if (d.m1.length < 400) { st.info = 'historique insuffisant (marché fermé ?)'; st.stage = { n: -1, label: 'HISTORIQUE INSUFFISANT', detail: '' }; return; }
    const last = d.m1[d.m1.length - 1]; if (t - (last.t + E.M1) > 10 * 60000) { st.info = 'marché fermé (pas de bougie récente)'; st.stage = { n: -1, label: 'MARCHÉ FERMÉ', detail: '' }; st.setup = null; return; }
    const P = E.prep(sym, d.m5, d.m1, { maxAgeH: this.config.maxAgeH }), j = d.m1.length - 1, skipZ = new Set(Object.keys(this.zoneDone).map(Number)), r = E.decide(P, j, Object.assign({}, this.decCfg(), { skipZones: skipZ }));
    st.zones = E.zonesView(P, j, { skipZones: skipZ }); st.zonesAt = t;   // pour le tracé automatique sur le graphique cTrader
    if (st.phase === 'PENDING' && st.type === 'REVERSAL' && st.planObj && st.sentAt && E.invalidAt(P, st.planObj, st.sentAt, this.config.expireMin) <= t) { await this.cancelPending(sym, 'zone invalidée (M5 clôturé au-delà de l’OB M5 ou cassure M5 opposée)'); return; }
    st.price = r.price; st.stage = r.stage; st.setup = r.setup; st.info = r.reason;
    st.planView = r.plan ? { type: r.plan.type, dir: r.plan.dir > 0 ? 'BUY' : 'SELL', entry: r.plan.entry, sl: r.plan.sl, tp1: r.plan.tp1, tp: r.plan.tp, rr: r.plan.rr, ob1: r.plan.ob1 || null } : null;
    if (st.phase !== 'SCAN' || !this.active) return;
    const plan = r.plan; if (!plan) return;
    if (this.skip[plan.id]) { st.info = 'setup déjà traité'; return; }
    await this.place(sym, name, plan, t);
  }
  async place(sym, name, plan, t) {
    const st = this.ph[sym], s = this.sess(), sp = s.specs[name], q = this.quote(name), S = plan.dir > 0, why = this.gate(sym);
    if (why) { st.info = why; return; }
    if (!q) { st.info = 'pas de prix'; return; }
    const pip = E.pairSpec(sym).pip; if ((q.ask - q.bid) > 6 * pip) { st.info = 'spread trop large (' + r2((q.ask - q.bid) / pip) + ' pips)'; return; }
    const bal = num(s.balance, 0), sz = this.sizing(sp, name, bal, this.config.risk, plan.slDist);
    if (!sz) { st.info = 'conversion de devise indisponible'; return; }
    // 2 positions : le risque (1 %) s'applique à CHAQUE position → lot de chaque position = lot calculé pour 1 % ; risque total = 2 × 1 %
    const leg = sz.lots, total = Math.round(leg * 2 * 1e6) / 1e6, risk$ = r2(sz.risk$ * 2), realPct = sz.realPct, forced = sz.minLotForced;
    const id = 'S' + sym.slice(0, 3) + t.toString(36), px = x => Number(Number(x).toFixed(sp.digits)); let vol = s._volume(sp, leg); if (sp.maxVolume > 0) vol = Math.min(vol, sp.maxVolume);
    const market = plan.type === 'CONTINUATION', expire = t + this.config.expireMin * 60000;
    if (!market && (S ? q.ask <= plan.entry : q.bid >= plan.entry)) { st.info = 'prix déjà au niveau de l’entrée'; this.skip[plan.id] = true; return; }
    Object.assign(st, { id, planId: plan.id, planObj: plan, zoneT: plan.bosT, rrWhy: plan.rrWhy, type: plan.type, dir: S ? 'BUY' : 'SELL', entry: px(plan.entry), sl: px(plan.sl), tp1: px(plan.tp1), cancelPx: px(plan.cancelPx), tp: px(plan.tp), rr: plan.rr, slDist: plan.slDist, tp1Dist: plan.tp1Dist, tpDist: plan.tpDist, lots: total, legLots: leg, risk$, riskPct: this.config.risk, realRiskPct: realPct, minLotForced: forced, volume: vol, realized: 0, gotClose: false, tp1Hit: false, beDone: false, closing: null, bClose: null, phase: 'PENDING', sentAt: t });
    this.skip[plan.id] = true;   // un setup n'est tenté qu'une seule fois
    const base = L => ({ ctidTraderAccountId: s.accountId, symbolId: sp.symbolId, tradeSide: S ? 1 : 2, volume: vol, label: LABEL, comment: id + L });
    const send = async (L, tpPrice, tpDist) => {
      if (market) await s.client.request(PT.NEW_ORDER_REQ, Object.assign(base(L), { orderType: 1, relativeStopLoss: s._grid(sp, plan.slDist), relativeTakeProfit: s._grid(sp, tpDist) }));
      else await s.client.request(PT.NEW_ORDER_REQ, Object.assign(base(L), { orderType: 2, limitPrice: st.entry, stopLoss: st.sl, takeProfit: px(tpPrice), timeInForce: 1, expirationTimestamp: expire }));
    };
    try {
      await send('A', plan.tp1, plan.tp1Dist);                         // position 1 → TP1 (RR/2)
      try { await send('B', plan.tp, plan.tpDist); } catch (e2) { this.log(sym + ' : position 2 refusée (' + (e2 && e2.message) + ') : seule la position 1 est active'); }   // position 2 → TP2
      st.info = market ? 'continuation : 2 positions envoyées au marché' : '2 ordres limit placés sur l’OB M1 (position 1 → TP1 · position 2 → TP2)';
      this.log(`${sym} : ${plan.type} ${st.dir} ${market ? 'MARCHÉ' : 'LIMIT ' + st.entry} · SL ${st.sl} · TP1 ${st.tp1} · TP2 ${st.tp} (RR 1:${plan.rr} · ${plan.rrWhy}) · 2 positions × ${leg} lot · risque ${realPct} % par position${forced ? ' (lot minimal : risque plus élevé que prévu)' : ''}`);
    } catch (er) { this.log(sym + ' : ordre refusé : ' + (er && er.message)); st.phase = 'SCAN'; st.info = 'ordre refusé'; }
    this.save();
  }
  mine(st, list) { return list.filter(x => x.comment === st.id + 'A' || x.comment === st.id + 'B'); }
  async cancelPending(sym, why) {
    const st = this.ph[sym], s = this.sess(); await this.refresh().catch(() => {});
    for (const o of this.mine(st, this.live.orders)) { try { await s.cancelOrder(o.id); } catch (e) { this.log(sym + ' : annulation impossible (' + (e && e.message) + ')'); return false; } }
    this.log(sym + ' : ordres retirés · ' + why);
    st.phase = 'SCAN'; st.info = 'retiré : ' + why; st.planObj = null; this.save(); return true;
  }
  /** bouton « Annuler » du site : ordres en attente -> retirés ; positions ouvertes -> fermées au marché */
  async cancel(sym) {
    sym = String(sym || '').toUpperCase(); const st = this.ph[sym]; if (!st) return { ok: false, error: 'paire inconnue' };
    await this.refresh().catch(() => {});
    if (st.phase === 'PENDING') return { ok: await this.cancelPending(sym, 'annulé par l’utilisateur') };
    if (st.phase === 'OPEN' || st.phase === 'BE') { const ps = this.mine(st, this.live.positions); if (!ps.length) return { ok: false, error: 'position introuvable' }; st.closing = 'MANUEL'; for (const p of ps) await this.closePos(p); return { ok: true }; }
    return { ok: false, error: 'rien à annuler' };
  }
  async closePos(p) { const s = this.sess(); try { await s.client.request(PT.CLOSE_POSITION_REQ, { ctidTraderAccountId: s.accountId, positionId: Number(p.id), volume: p.volume }); return true; } catch (e) { this.log('clôture ' + p.id + ' : ' + (e && e.message)); return false; } }
  /** BE : SL de la position 2 à son prix d'entrée (son TP2 ne change pas) */
  async amendBE(sym, p) {
    const st = this.ph[sym], s = this.sess(), sp = s.specs[st.name || ''] || s.specs[this.resolve(sym)];
    try { await s.client.request(PT.AMEND_POSITION_SLTP_REQ, { ctidTraderAccountId: s.accountId, positionId: Number(p.id), stopLoss: Number(Number(p.price).toFixed(sp.digits)), takeProfit: p.tp || st.tp }); return true; }
    catch (e) { this.log(sym + ' : BE impossible : ' + (e && e.message)); return false; }
  }
  async manage(sym) {
    const st = this.ph[sym], t = this.now(), pa = this.live.positions.find(x => x.comment === st.id + 'A'), pb = this.live.positions.find(x => x.comment === st.id + 'B'), anyOrd = this.mine(st, this.live.orders).length > 0, q = this.quote(st.name || this.resolve(sym) || ''), S = st.dir === 'BUY';
    if (st.phase === 'PENDING') {
      if (pa || pb) {
        st.phase = 'OPEN'; st.openedAt = t; st.fill = (pa || pb).price;
        if (st.type === 'CONTINUATION') { st.entry = st.fill; st.sl = Number((S ? st.fill - st.slDist : st.fill + st.slDist).toFixed(5)); st.tp1 = Number((S ? st.fill + st.tp1Dist : st.fill - st.tp1Dist).toFixed(5)); st.tp = Number((S ? st.fill + st.tpDist : st.fill - st.tpDist).toFixed(5)); }
        const k = sym + '|' + this.dayKey(); this.counts[k] = (this.counts[k] || 0) + 1; if (st.zoneT != null) this.zoneDone[String(st.zoneT)] = t; Object.keys(this.zoneDone).forEach(z => { if (t - this.zoneDone[z] > 4 * 86400000) delete this.zoneDone[z]; }); st.info = '2 positions ouvertes'; this.log(`${sym} : ${st.dir} ouvert @ ${st.fill} (position 1 → TP1 · position 2 → TP2)`); this.save(); return;
      }
      if (!anyOrd && t - st.sentAt > 8000) { st.phase = 'SCAN'; st.info = 'ordres expirés / annulés'; st.planObj = null; this.save(); return; }
      if (anyOrd && q && st.cancelPx != null && (S ? q.bid >= st.cancelPx : q.ask <= st.cancelPx)) await this.cancelPending(sym, 'le prix est parti à 50 % du setup sans remplir l’ordre');
      return;
    }
    if (st.phase !== 'OPEN' && st.phase !== 'BE') return;
    if (!pa && !pb) { if (!st.gotClose && t - (st.lastSeen || t) < 4000) return; return this.finish(sym); }
    st.lastSeen = t;
    if (!st.beDone && q && !st.busyBe && (S ? q.bid >= st.tp1 : q.ask <= st.tp1)) {        // TP1 touché → BE sur la position B
      st.busyBe = true; st.tp1Hit = true;
      try {
        if (!pb || await this.amendBE(sym, pb)) { st.beDone = true; st.phase = 'BE'; st.info = 'TP1 atteint : BE actif (SL de la position 2 à l’entrée)'; this.log(sym + ' : TP1 touché → BE sur la position 2'); this.save(); }
      } finally { st.busyBe = false; }
    }
  }
  finish(sym) {
    const st = this.ph[sym], net = r2(st.realized || 0), R = st.risk$ > 0 ? Math.round(net / (st.risk$ / 2) * 100) / 100 : 0;
    let res;
    if (st.closing) res = 'MANUEL';
    else if (st.tp1Hit) res = (st.bClose != null && Math.abs(st.bClose - st.tp) <= Math.max(0.15 * st.slDist, 0.05 * st.tpDist)) ? 'TP' : 'BE';   // TP1 + TP2  ou  TP1 + BE (les deux = gagnant)
    else res = net > 0 ? 'BE' : 'SL';
    const S = this.stats, SY = S.bySymbol[sym] || (S.bySymbol[sym] = { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 });
    [S, SY].forEach(x => { x.trades = (x.trades || 0) + 1; x.pnl = r2((x.pnl || 0) + net); x.rTotal = r2((x.rTotal || 0) + R); if (res === 'TP') x.tp = (x.tp || 0) + 1; else if (res === 'BE') x.be = (x.be || 0) + 1; else if (res === 'SL') x.sl = (x.sl || 0) + 1; });
    this.day.pnl = r2((this.day.pnl || 0) + net); if (res === 'TP' || res === 'BE') this.day.wins = (this.day.wins || 0) + 1;   // 2 trades gagnants → pause jusqu'à demain
    this.history.unshift({ symbol: sym, type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp1: st.tp1, tp: st.tp, rr: st.rr, rrWhy: st.rrWhy, lots: st.lots, openedAt: st.openedAt, closedAt: this.now(), res: res === 'TP' ? 'TP1 + TP2' : res === 'BE' ? 'TP1 + BE' : res, r: R, pnl: net });
    this.log(`${sym} : clôturé → ${res === 'TP' ? 'TP1 + TP2' : res === 'BE' ? 'TP1 + BE' : res} ${net >= 0 ? '+' : ''}${net} $`);
    this.ph[sym] = { phase: 'SCAN', info: 'en attente du prochain setup', name: st.name }; this.save();
  }
  async tick() {
    if (this.busy) return; this.busy = true;
    try {
      if (!this.connected()) return;
      this.attach(); const s = this.sess(), t = this.now(), dk = this.dayKey();
      if (this.day.date !== dk) { this.day = { date: dk, startBalance: num(s.balance, null), pnl: 0, wins: 0 }; this.save(); }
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
    for (const p of this.live.positions) { const k = Object.keys(this.ph).find(x => this.ph[x].id && String(p.comment).indexOf(this.ph[x].id) === 0); if (k) this.ph[k].closing = 'MANUEL'; await this.closePos(p); }
    for (const o of this.live.orders) { try { await s.cancelOrder(o.id); } catch (e) { /* ignore */ } }
    Object.keys(this.ph).forEach(k => { if (this.ph[k].phase === 'PENDING') { this.ph[k].phase = 'SCAN'; this.ph[k].info = 'annulé : ' + (reason || 'arrêt'); } });
    this.save(); return { ok: true };
  }
  runningJob() { return Object.values(this.jobs).some(j => j.status === 'run'); }
  /** données du tracé automatique (lues par l'indicateur cTrader AresZones) : zones OB M5, cassure, zone d'entrée, entry / SL / TP1 / TP2 */
  chart(symbol) {
    const want = String(symbol || '').toUpperCase(), sym = this.config.symbols.find(x => x === want) || this.config.symbols[0], st = this.ph[sym] || { phase: 'SCAN' };
    const live = st.phase === 'PENDING' || st.phase === 'OPEN' || st.phase === 'BE', stg = st.stage || { label: 'ANALYSE' };
    const trade = live ? { type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp1: st.tp1, tp: st.tp, rr: st.rr, beDone: !!st.beDone, phase: st.phase, ob1: (st.planObj && st.planObj.ob1) || null } : null;
    return { ok: true, symbol: sym, at: this.now(), zonesAt: st.zonesAt || 0, active: this.active, state: st.phase === 'SCAN' ? stg.label : (STATE_LABEL[st.phase] || st.phase), price: st.price || null, maxAgeH: this.config.maxAgeH, zones: st.zones || [], plan: live ? null : (st.planView || null), trade };
  }
  status() {
    const s = this.sess(), c = this.connected(), SY = this.stats.bySymbol, cfg = this.config;
    const pairs = cfg.symbols.map(sym => {
      const st = this.ph[sym] || { phase: 'SCAN', info: '' }, y = SY[sym] || { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 }, live = st.phase === 'PENDING' || st.phase === 'OPEN' || st.phase === 'BE';
      const stg = st.stage || { n: -1, label: 'ANALYSE', detail: '' };
      return { symbol: sym, broker: st.name || null, phase: st.phase, state: st.phase === 'SCAN' ? stg.label : (st.phase === 'PENDING' && st.type === 'CONTINUATION' ? 'ENTRY CONTINUATION · 2 POSITIONS EN COURS D’OUVERTURE' : (STATE_LABEL[st.phase] || st.phase)), stage: stg, info: st.phase === 'SCAN' ? (stg.detail || st.info || '') : (st.info || ''), price: st.price || null,
        setup: st.setup ? { dir: st.setup.dir === 1 ? 'BUY' : 'SELL', level: st.setup.level, ob5: st.setup.ob5, touched: st.setup.touched } : null,
        trade: live ? { type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp1: st.tp1, tp: st.tp, rr: st.rr, rrWhy: st.rrWhy, lots: st.lots, legLots: st.legLots, risk$: st.risk$, riskPct: st.riskPct, realRiskPct: st.realRiskPct, minLotForced: !!st.minLotForced, beDone: !!st.beDone } : null, cancellable: live,
        today: this.counts[sym + '|' + this.dayKey()] || 0, winsToday: this.day.wins || 0, session: (E.sessionOf(this.now()) || {}).label || null,
        stats: { trades: y.trades, tp: y.tp, be: y.be, sl: y.sl, winTp: y.trades ? Math.round(y.tp / y.trades * 1000) / 10 : 0, winBe: y.trades ? Math.round((y.tp + y.be) / y.trades * 1000) / 10 : 0, rTotal: r2(y.rTotal || 0), pnl: y.pnl } };
    });
    const S = this.stats, tot = { trades: S.trades || 0, tp: S.tp || 0, be: S.be || 0, sl: S.sl || 0, pnl: S.pnl || 0, rTotal: r2(S.rTotal || 0) }; tot.winTp = tot.trades ? Math.round(tot.tp / tot.trades * 1000) / 10 : 0; tot.winBe = tot.trades ? Math.round((tot.tp + tot.be) / tot.trades * 1000) / 10 : 0;
    const job = Object.values(this.jobs).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
    return { ok: true, active: this.active, connected: c, state: !c ? 'CTRADER NON CONNECTÉ' : this.active ? 'ROBOT ACTIF' : 'ARRÊTÉ', balance: c ? num(s.balance, null) : null, config: cfg, dayPnl: this.day.pnl || 0, backtestAt: this.btAt, btMeta: this.btMeta || null, pairs, total: tot, history: this.history.slice(0, 50), logs: this.logs.slice(0, 40), job: job ? { id: job.id, status: job.status, progress: job.progress, msg: job.msg, error: job.error } : null, rows: this.btRows };
  }

  /* ---------- backtest (données M1 réelles du broker) : trades, win % (TP), TP / SL, P/L, REVERSAL vs CONTINUATION ---------- */
  backtestStart(P) {
    if (!this.connected()) throw new Error('cTrader non connecté');
    if (this.runningJob()) throw new Error('un backtest est déjà en cours');
    const s = this.sess(), id = 'bt' + this.now().toString(36), DAY = 86400000, nowT = this.now(); let from, to;
    if (P && P.from && P.to) {   // dates choisies (UTC) : du début du jour « from » jusqu'à la fin du jour « to » (plafonné à maintenant)
      from = Date.parse(String(P.from) + 'T00:00:00Z'); to = Date.parse(String(P.to) + 'T00:00:00Z') + DAY;
      if (isNaN(from) || isNaN(to)) throw new Error('dates invalides');
      to = Math.min(to, nowT);
    } else { const d0 = clamp(Math.round(num(P && P.days, this.config.btDays)), 3, 365); to = nowT; from = to - d0 * DAY; }
    if (!(from < to)) throw new Error('la date de début doit être avant la date de fin');
    if (to - from > 365 * DAY) throw new Error('période maximale : 1 an (365 jours)');
    if (to - from < 2 * DAY) throw new Error('période minimale : 2 jours');
    const days = Math.ceil((to - from) / DAY - 1e-9), iso = t => new Date(t).toISOString().slice(0, 10), period = iso(from) + ' → ' + iso(to - 1) + ' (' + days + ' j)';
    const capital = clamp(num(P && P.capital, this.config.btCapital), 5, 1000000), riskPct = clamp(num(P && P.risk, this.config.btRisk), 0.1, 10);
    const job = this.jobs[id] = { id, status: 'run', progress: 0, msg: 'démarrage', days, startedAt: this.now(), result: null, error: null };
    Object.keys(this.jobs).slice(0, -3).forEach(k => delete this.jobs[k]);
    (async () => {
      try {
        const syms = this.config.symbols, weeks = (to - from) / (7 * 86400000), prep = {}, sim = {}, c = this.config;
        for (let i = 0; i < syms.length; i++) {
          const sym = syms[i], name = this.resolve(sym); if (!name) throw new Error('symbole introuvable chez le broker : ' + sym);
          const m1 = (await s.fetchHistory(name, 1, from - 3 * 86400000, to, f => { job.progress = 0.7 * (i + f) / syms.length; job.msg = sym + ' : historique M1'; })).filter(b => b.t + E.M1 <= to);
          if (m1.length < 2000) throw new Error('historique M1 trop court pour ' + sym + ' (' + m1.length + ' bougies)');
          prep[sym] = E.prep(sym, E.agg(m1, E.M5, to), m1, { maxAgeH: c.maxAgeH });
          const sp = s.specs[name], rate = s._quoteToDeposit(name) || 1;
          sim[sym] = { capital, riskPct, perLotPerPrice: this.unitsPerLot(sp) * rate, minLot: sp.minLot || 0.01, lotStep: sp.lotStep || 0.01, maxLot: sp.maxLot || 1e9 };
        }
        job.msg = 'simulation'; await sleep(5);
        let all = []; const per = {}, funnel = {};
        for (const sym of syms) {
          const diag = {}, tr = E.backtest(prep[sym], Object.assign({}, this.decCfg(), { from, to, diag })); Object.keys(diag).forEach(k => { funnel[k] = (funnel[k] || 0) + diag[k]; }); E.pnlOf(tr, sim[sym]); all = all.concat(tr); per[sym] = E.statsOf(tr, weeks);
        }
        const rows = [{ total: E.statsOf(all, weeks), per, funnel }]; job.progress = 1;
        this.btRows = rows; this.btAt = this.now(); this.btMeta = { days, capital, risk: riskPct, from: iso(from), to: iso(to - 1) };
        job.result = { rows, meta: this.btMeta, note: 'Capital ' + capital + ' $ · risque ' + riskPct + ' % par position (2 positions : TP1 = RR/2 + TP2 RR 1:2 ou 1:3 automatique, BE après TP1) · R = risque d’une position · ' + period + ' · London + New York · 1 trade par zone · pause après 2 trades gagnants/jour · spread inclus, commission non incluse · TP1 + BE = gagnant. Simulation : peut être plus belle que la réalité.' };
        job.status = 'done'; job.progress = 1; job.msg = 'terminé · ' + period;
        this.log('backtest terminé : ' + period); this.save();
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
