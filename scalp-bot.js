'use strict';
/**
 * SCALP M5 → M1 — robot cTrader (XAUUSD uniquement · 2 positions : position 1 → TP1 (50 % du chemin), position 2 → TP2 (RR 1:3) + BE sur la position 2 · sessions Asie 00–07 + London 07–11 + New York 12:30–16 (UTC) · 4 trades/jour max · 1 trade par zone (après TP/BE/SL : nouvelle zone, sinon attendre le prochain High/Low) · une seule direction par session (celle de la 1re cassure M5) · après 2 SL stop jusqu'à demain).
 * M5 : dernier high/low cassé (clôture) + OB M5. OB touché → reversal seulement (OB M1, ordre limit) ; OB non touché → continuation seulement (cassure High/Low M1, marché).
 * Gestion : TOUJOURS 2 POSITIONS par setup (même entrée, même SL) : position 1 → TP1 = 50 % du chemin vers TP2 · position 2 → TP2 = RR 1:3 (continuation et reversal) · quand TP1 est atteint, le SL de la position 2 passe à l'entrée (BE).
 *   Le risque du setup est partagé en 2 ; chaque position a AU MOINS le lot minimal (jamais de position unique) : lot trop petit = 2 × lot minimal, le risque réel est alors plus élevé que prévu.
 *   Compte NETTED (les positions de même sens fusionnent) : 1 position de volume total avec TP2, et le robot ENCAISSE la moitié du volume à TP1 (clôture partielle) puis met le reste à BE : même résultat que 2 positions.
 * Ordres envoyés pour de vrai (utiliser un compte DEMO pour tester). Aucun profit n'est garanti.
 * L'API (/api/smc/*) est conservée : status, active, config, cancel, close-all, emergency, reset-stats, backtest.
 */
const fs = require('fs');
const path = require('path');
const { PT } = require('./ctrader/client');
const E = require('./scalp-engine');
const store = require('./supabase-store');   // sauvegarde Supabase (SUPABASE_URL + SUPABASE_KEY) : survit aux redémarrages / déploiements de Render ; le fichier local reste en secours
const HTF = require('./htf');   // confirmation M15 / H1
const PF = require('./prop-firm');   // mode PROP FIRM (règles du compte) : même stratégie, protections en plus

const LABEL = 'ARESSCALP';
const PAIRS = ['XAUUSD'];   // Gold uniquement
const MAX_PER_DAY = 4;      // 4 trades par jour maximum (fixe)
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r2 = x => Math.round(x * 100) / 100;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FIXED = { symbols: PAIRS.slice(), entryAt: 'PROX', slMinPips: 50, slMaxPips: 80, skipHours: [2], sessOff: [], biasM15: false, maxAgeH: 4, expireMin: 120, rrCont: 3, rrRev: 3, tp1At: 0.5, part: 0.5, maxTradesPerDay: MAX_PER_DAY };   // règles fixes, aucun réglage
/** trous dans l'historique M1 (> 4 jours sans bougie : un week-end = 2 j) : le backtest ne peut pas trader là, il faut le signaler */
function gapsOf(m1, from, to) {
  const D = 86400000, out = []; let prev = null;
  for (const b of m1) { if (b.t > to) break; if (b.t < from - D) { prev = b.t; continue; } const ref = prev == null ? from : Math.max(prev, from - D); if (b.t - ref > 4 * D && b.t > from) out.push({ a: Math.max(ref, from), b: b.t }); prev = b.t; }
  if (prev != null && to - prev > 4 * D) out.push({ a: prev, b: to });
  return out;
}
const DEFAULTS = Object.assign({ aliases: {}, risk: 1, maxDailyLossPct: 3, btDays: 30, btCapital: 1000, btRisk: 1 }, FIXED);
const STATE_LABEL = { SCAN: 'ANALYSE', PENDING: 'ENTRÉE EN COURS', OPEN: 'POSITION OUVERTE', BE: 'TP1 ATTEINT · POSITION 1 ENCAISSÉE · BE ACTIF' };

class UserScalp {
  constructor({ userId, dataRoot, manager, kind }) {
    this.kind = kind === 'PROP' ? 'PROP' : 'ROBOT'; this.label = this.kind === 'PROP' ? 'ARESPROP' : LABEL; this.selMode = null; this.selected = false;
    this.storeKey = this.kind === 'PROP' ? 'prop__' + userId : userId;
    this.userId = userId; this.manager = manager; this.file = path.join(dataRoot, (this.kind === 'PROP' ? 'prop-' : 'scalp-') + userId + '.json');
    this.active = false; this.config = JSON.parse(JSON.stringify(DEFAULTS)); this.btRows = null; this.btAt = 0; this.btMeta = null;
    this.ph = {}; this.stats = { bySymbol: {} }; this.history = []; this.counts = {}; this.skip = {}; this.logs = [];
    this.day = { date: null, startBalance: null, pnl: 0 }; this.live = { positions: [], orders: [], at: 0 };
    this.busy = false; this.lastRef = 0; this.jobs = {}; this._client = null; this.prop = PF.load(null);
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.active = j.active === true; Object.assign(this.config, j.config || {}); ['btRows', 'btAt', 'btMeta', 'stats', 'history', 'counts', 'skip', 'day'].forEach(k => { if (j[k] !== undefined) this[k] = j[k]; }); this.prop = PF.load(j.prop); this.lastCloseT = j.lastCloseT || 0; this.savedAt = j.savedAt || 0; this.selMode = j.selMode || null; } catch (e) { /* premier démarrage */ }
    this.fixKind();
    Object.assign(this.config, FIXED); ['mode', 'session', 'beRatio', 'rr', 'rr1', 'beAt', 'cooldownMin'].forEach(k => delete this.config[k]);   // Gold seul · 1 trade/session · règles fixes, même si un ancien fichier d'état contient autre chose
    this.savedAt = this.savedAt || 0; this.ready = !store.enabled(); this.dirty = false; this._rt = null; this._remoteErr = false; this._remoteOk = false;
    if (store.enabled()) this.hydrate();
  }
  /** état complet à sauvegarder (fichier + Supabase) : réglages, stats, historique, compteurs, mode, règles et suivi PROP FIRM */
  snapshot() {
    const skip = {}; Object.keys(this.skip || {}).slice(-1500).forEach(k => { skip[k] = this.skip[k]; });   // les plus récents seulement
    return { active: this.active, config: this.config, stats: this.stats, history: this.history.slice(0, 300), counts: this.counts, skip, day: this.day, prop: this.prop, lastCloseT: this.lastCloseT || 0, selMode: this.selMode, savedAt: this.savedAt };
  }
  applyState(j) {
    this.active = j.active === true; Object.assign(this.config, j.config || {});
    ['stats', 'history', 'counts', 'skip', 'day'].forEach(k => { if (j[k] !== undefined) this[k] = j[k]; });
    if (j.prop) this.prop = PF.load(j.prop); this.lastCloseT = j.lastCloseT || 0;
    Object.assign(this.config, FIXED); ['mode', 'session', 'beRatio', 'rr', 'rr1', 'beAt', 'cooldownMin'].forEach(k => delete this.config[k]); this.savedAt = j.savedAt || 0; if (j.selMode) this.selMode = j.selMode; this.fixKind();
  }
  /** chaque instance a UN mode fixe ; l'ancien état commun (avant séparation) reste au ROBOT, les règles PROP FIRM sont reprises par l'instance PROP */
  fixKind() {
    if (this.kind === 'ROBOT' && !this.selMode && this.savedAt) { this.selMode = this.prop.mode; if (this.selMode === 'PROP') { this.legacyActive = this.active; this.active = false; } }
    this.prop.mode = this.kind;
  }
  /** au démarrage : relit l'état depuis Supabase (le plus récent gagne) ; sinon envoie l'état local. Le robot n'analyse pas avant la fin (12 s max). */
  async hydrate() {
    const done = setTimeout(() => { this.ready = true; }, 12000);
    try {
      const r = await store.load(this.storeKey);
      if (r && !this.dirty && (r.savedAt || 0) >= (this.savedAt || 0)) { this.applyState(r); this._remoteOk = true; this.log('Supabase : état relu (stats, historique, PROP FIRM)'); }
      else { this.queueRemote(0); }
    } catch (e) { this._remoteErr = true; this.log('Supabase indisponible (fichier local utilisé) : ' + String(e && e.message || e).slice(0, 140)); }
    clearTimeout(done); this.ready = true;
  }
  queueRemote(delay) {
    if (!store.enabled()) return; clearTimeout(this._rt);
    this._rt = setTimeout(() => { store.save(this.storeKey, this.snapshot()).then(() => { if (this._remoteErr || !this._remoteOk) { this._remoteErr = false; this._remoteOk = true; this.log('Supabase : sauvegarde OK'); } }).catch(e => { if (!this._remoteErr) { this._remoteErr = true; this.log('Supabase : sauvegarde impossible (' + String(e && e.message || e).slice(0, 140) + ')'); } }); }, delay == null ? 1500 : delay);
  }
  now() { return Date.now(); }
  log(m) { this.logs.unshift({ t: new Date().toISOString(), msg: String(m).slice(0, 240) }); if (this.logs.length > 120) this.logs.length = 120; }
  save() {
    this.dirty = true; this.savedAt = Date.now();
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify({ active: this.active, config: this.config, btRows: this.btRows, btAt: this.btAt, btMeta: this.btMeta, stats: this.stats, history: this.history.slice(0, 300), counts: this.counts, skip: this.skip, day: this.day, prop: this.prop, lastCloseT: this.lastCloseT || 0, selMode: this.selMode, savedAt: this.savedAt })); } catch (e) { /* ignore */ }
    this.queueRemote();
  }
  sess() { try { return this.manager.session(this.userId); } catch (e) { return null; } }
  connected() { const s = this.sess(); return !!(s && s.status === 'CONNECTED' && s.client && s.client.ready && s.accountId); }
  dayKey() { return new Date(this.now()).toISOString().slice(0, 10); }
  /** solde + equity (solde + P/L latent) du compte ; equity = solde si l'info n'est pas fraîche */
  propSnap() {
    const s = this.sess(); if (!s) return null; const bal = Number(s.balance); if (!(bal > 0)) return null; let eq = bal;
    try { const a = s.engine && typeof s.engine.getAccount === 'function' ? s.engine.getAccount() : null; if (a && Number.isFinite(Number(a.equity)) && this.now() - a.at < 90000) eq = Number(a.equity); } catch (e) { /* solde seul */ }
    let name = null, leverage = null;
    try { const ps = typeof s.publicStatus === 'function' ? s.publicStatus() : null; if (ps) { const a = (ps.accounts || []).find(x => String(x.accountId) === String(ps.accountId)); name = (a && a.broker) || ps.brokerName || null; leverage = Number(ps.leverage) > 0 ? Number(ps.leverage) : null; } } catch (e) { /* nom/levier inconnus */ }
    let login = null; try { const ps2 = typeof s.publicStatus === 'function' ? s.publicStatus() : null; if (ps2) { const a2 = (ps2.accounts || []).find(x => String(x.accountId) === String(ps2.accountId)); login = (a2 && a2.login) || null; } } catch (e) { /* login inconnu */ }
    return { balance: bal, equity: eq, name, leverage, login, accountId: this.accId() };
  }
  accId() { const s = this.sess(); return s && s.accountId ? String(s.accountId) : null; }
  /** SUIT LE COMPTE cTrader : à chaque changement de compte, les règles + le suivi (solde initial, phase, jours…) du compte quitté sont mémorisés,
   *  ceux du nouveau compte sont rechargés (ou créés : phase suivante si l'objectif du compte précédent était atteint, sinon phase 1 ; règles reprises du compte précédent). */
  propAutoSync() {
    if (this.kind !== 'PROP') return false;
    const id = this.accId(); if (!id) return false; const P = this.prop;
    if (P.accId === id) return false;
    if (!P.byAcc || typeof P.byAcc !== 'object') P.byAcc = {};
    const prev = P.accId, reached = !!(P.st.locked && /^OBJECTIF/i.test(P.st.locked.msg)), prevPhase = P.st.phase || 1;
    if (prev) P.byAcc[prev] = { rules: PF.clone(P.rules), st: PF.clone(P.st) };
    if (P.byAcc[id]) { const l = PF.load({ rules: P.byAcc[id].rules, st: P.byAcc[id].st }); P.rules = l.rules; P.st = l.st; }
    else if (prev) { P.st = PF.newState(); P.st.phase = reached ? prevPhase + 1 : 1; }
    P.accId = id;
    if (prev) { if (this.active) this.active = false; this.log('PROP FIRM : compte cTrader changé (' + prev + ' → ' + id + ') · réglages et suivi du compte rechargés · phase ' + PF.phaseLabel(P) + (P.byAcc[id] ? '' : ' · solde initial repris sur le nouveau compte') + ' · robot arrêté : réactiver avec « Activer »'); }
    this.save(); return true;
  }
  setProp(src) { this.propAutoSync(); this.prop.rules = PF.normRules(src, this.prop.rules); this.log('PROP FIRM : règles enregistrées'); this.save(); return { ok: true, rules: this.prop.rules }; }
  /** réinitialise le challenge (phase 1 ; le solde initial est repris AUTOMATIQUEMENT sur le compte) ; next=true : phase suivante */
  propReset(next) {
    if (next === true) { PF.advance(this.prop); this.log('PROP FIRM : phase suivante · nouveau challenge (solde pris sur le compte)'); }
    else { PF.reset(this.prop); this.log('PROP FIRM : challenge réinitialisé (solde initial repris sur le compte, jours, verrou)'); }
    this.save(); return { ok: true };
  }

  /** risque par trade en vigueur : réglage PROP FIRM en mode PROP, sinon réglage du robot */
  riskNow() { return this.prop.mode === 'PROP' && this.prop.rules.riskOn !== false ? this.prop.rules.riskPct : this.config.risk; }
  /** à chaque tick (mode PROP FIRM) : jour, plus haut ; robot actif → dépassement = tout fermer + pause du jour ou arrêt */
  async propCheck(t) {
    const sn = this.propSnap(); if (!sn) return; const r = PF.step(this.prop, sn, t, this.active);
    if (r.changed) this.save(); if (!r.event) return;
    const e = r.event; this.log('PROP FIRM : ' + e.msg + (e.type === 'LOCK' ? ' → robot arrêté' : ' → pause jusqu’au prochain jour prop firm'));
    try { await this.closeAll('PROP FIRM : ' + e.msg); } catch (er) { this.log('PROP FIRM : fermeture impossible (' + (er && er.message) + ')'); }
    if (e.type === 'LOCK') { this.active = false; this.save(); }
  }
  setActive(on) {
    if (on === true && this.prop.mode === 'PROP') {
      if (this.prop.st.locked && /^OBJECTIF/i.test(this.prop.st.locked.msg)) { PF.advance(this.prop); this.log('PROP FIRM : objectif atteint → phase suivante automatique (nouveau solde initial)'); }
      else if (this.prop.st.locked) throw new Error('PROP FIRM : ' + this.prop.st.locked.msg + ' — réinitialiser le challenge pour repartir');
      if (this.prop.st.initial == null) { const sn = this.propSnap(); if (!sn) throw new Error('PROP FIRM : solde inconnu (cTrader non connecté ?)'); PF.begin(this.prop, sn.balance, this.now()); this.log('PROP FIRM : challenge démarré · solde initial ' + r2(this.prop.st.initial) + ' $'); }
    }
    this.active = on === true; this.log(this.active ? 'robot ACTIVÉ' : 'robot ARRÊTÉ (les trades ouverts restent protégés par leur SL/TP)'); this.save(); return { ok: true, active: this.active }; }
  setConfig(src) {
    const c = this.config; src = src || {};
    const n = (k, lo, hi) => { if (src[k] !== undefined && src[k] !== '' && Number.isFinite(Number(src[k]))) c[k] = clamp(Number(src[k]), lo, hi); };
    n('risk', 0.1, 10); n('maxDailyLossPct', 0.5, 50); n('btDays', 3, 365); n('btCapital', 5, 1000000); n('btRisk', 0.1, 10);
    if (src.aliases && typeof src.aliases === 'object') PAIRS.forEach(k => { if (typeof src.aliases[k] === 'string') c.aliases[k] = norm(src.aliases[k]); });
    Object.assign(c, FIXED); this.save(); return { ok: true, config: c };
  }
  resetStats() { this.stats = { bySymbol: {} }; this.history = []; this.counts = {}; this.save(); return { ok: true }; }
  decCfg() { const c = this.config; return { rrCont: c.rrCont, rrRev: c.rrRev, tp1At: c.tp1At, part: c.part, entryAt: c.entryAt, slMinPips: c.slMinPips, slMaxPips: c.slMaxPips, skipHours: c.skipHours, sessOff: c.sessOff, biasM15: c.biasM15, maxAgeH: c.maxAgeH, expireMin: c.expireMin, maxPerDay: c.maxTradesPerDay, minZoneT: this.lastCloseT || 0 }; }   // minZoneT : après un TP / SL / BE, seule une zone créée APRÈS la clôture du trade est acceptée

  resolve(want) {
    const s = this.sess(), specs = (s && s.specs) || {}, a = this.config.aliases[want]; if (a && specs[a]) return a;
    return Object.keys(specs).find(k => E.PAIR_MATCH[want].test(k)) || null;
  }
  attach() {
    const s = this.sess(); if (!s || !s.client || this._client === s.client) return; this._client = s.client;
    s.client.on('message', m => { try { if (m && m.payloadType === PT.EXECUTION_EVENT) this.onExec(m.payload || {}); } catch (e) { this.log('exec : ' + (e && e.message)); } });
  }
  onExec(p) {
    const d = p.deal, pos = p.position; if (!d || !d.closePositionDetail || !pos || !pos.tradeData || pos.tradeData.label !== this.label) return;
    const cm = String(pos.tradeData.comment || ''), leg = cm.slice(-1), id = cm.slice(0, -1), sym = Object.keys(this.ph).find(k => this.ph[k].id === id); if (!sym) return;
    const st = this.ph[sym], c = d.closePositionDetail, s = this.sess(), md = c.moneyDigits != null ? Number(c.moneyDigits) : (s && s.moneyDigits != null ? Number(s.moneyDigits) : 2), gross = Number(c.grossProfit);
    st.realized = r2((st.realized || 0) + (gross + Number(c.swap || 0) + Number(c.commission || 0) + Number(c.pnlConversionFee || 0)) / Math.pow(10, md));
    st.closePx = Number(d.executionPrice) || st.closePx;                // prix de clôture de la position (TP, BE ou SL)
    st.gotClose = true; st.nClose = (st.nClose || 0) + 1;   // une clôture par position (2 positions = 2 événements)
  }
  async refresh() {
    const s = this.sess(), rec = await s.client.request(PT.RECONCILE_REQ, { ctidTraderAccountId: s.accountId });
    const positions = (rec.payload.position || []).filter(p => p && p.tradeData && p.tradeData.label === this.label && (p.positionStatus === 1 || p.positionStatus === 'POSITION_STATUS_OPEN' || p.positionStatus == null))
      .map(p => ({ id: String(p.positionId), comment: String(p.tradeData.comment || ''), volume: Number(p.tradeData.volume), price: Number(p.price), tp: Number(p.takeProfit) || null, sl: Number(p.stopLoss) || null }));
    const orders = (rec.payload.order || []).filter(o => o && o.tradeData && o.tradeData.label === this.label).map(o => ({ id: String(o.orderId), comment: String(o.tradeData.comment || '') }));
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
  /** M1 des 4 derniers jours (fermées uniquement) ; le M5 est agrégé depuis le M1 */
  async bars(name) {
    const s = this.sess(), t = this.now();
    const m1 = (await s.fetchHistory(name, 1, t - 4 * 86400000, t)).filter(b => b.t + E.M1 <= t);
    return { m1, m5: E.agg(m1, E.M5, t) };
  }
  /** règles : sessions Asie/London/NY · 4 trades/jour max · après un trade (TP/BE/SL) : nouvelle zone · 2 SL dans la journée = stop jusqu'à demain */
  blockNow(t) {
    const d = this.day || {}, ss = E.sessionAt(t);
    if (d.stop) return '2 SL aujourd’hui : plus de trade jusqu’à demain (UTC)';
    if (!ss) { const nx = E.nextSession(t); return 'hors session (Asie 00–07 · London 07–11 · New York 12:30–16 UTC)' + (nx ? ' · prochaine : ' + nx.name : ''); }
    if ((this.config.sessOff || []).includes(ss.name)) return 'session ' + ss.name + ' désactivée';
    const h = new Date(t).getUTCHours(); if ((this.config.skipHours || []).includes(h)) return 'heure exclue (' + h + ':00 UTC : trop de SL dans les tests)';
    if (ss.endT - t < 120000) return 'fin de la session ' + ss.name;
    return null;
  }
  gate(sym) {
    const c = this.config, s = this.sess(), blk = this.blockNow(this.now()); if (blk) return blk;
    if ((this.counts[sym + '|' + this.dayKey()] || 0) >= c.maxTradesPerDay) return c.maxTradesPerDay + ' trade(s) / jour déjà pris sur ' + sym;
    if (this.prop.mode !== 'PROP' && c.maxDailyLossPct > 0 && this.day.startBalance > 0 && -(this.day.pnl || 0) >= this.day.startBalance * c.maxDailyLossPct / 100) return 'pause : perte du jour atteinte';
    if (!(num(s.balance, 0) > 0)) return 'solde inconnu';
    if (this.prop.mode === 'PROP') { const sn = this.propSnap(); if (!sn) return 'PROP FIRM : solde inconnu'; const b = PF.blockOf(this.prop, sn, this.now()); if (b) return 'PROP FIRM : ' + b.msg; }
    return null;
  }

  async scan(sym, name, t) {
    const st = this.ph[sym], d = await this.bars(name);
    if (d.m1.length < 400) { st.info = 'historique insuffisant (marché fermé ?)'; st.stage = { n: -1, label: 'HISTORIQUE INSUFFISANT', detail: '' }; return; }
    const last = d.m1[d.m1.length - 1]; if (t - (last.t + E.M1) > 10 * 60000) { st.info = 'marché fermé (pas de bougie récente)'; st.stage = { n: -1, label: 'MARCHÉ FERMÉ', detail: '' }; st.setup = null; return; }
    const P = E.prep(sym, d.m5, d.m1, { maxAgeH: this.config.maxAgeH, }), j = d.m1.length - 1, r = E.decide(P, j, Object.assign({}, this.decCfg(), { usedZones: { has: k => !!this.skip['Z|' + k] } }));
    st.price = r.price; st.stage = r.stage; st.setup = r.setup; st.info = r.reason;
    const cf = this.conf = HTF.confirm(d.m1, t), side = cf && cf.dir ? (cf.dir > 0 ? 'BUY' : 'SELL') : null;
    if (st.phase === 'PENDING' && side && st.dir !== side) { await this.cancelPending(sym, 'confirmation HTF ' + side + ' (' + cf.name + ' ' + cf.tf + ')'); return; }
    if (st.phase !== 'SCAN') return;
    if (!side) { st.setup = null; st.info = 'attente d’une confirmation HTF'; st.stage = { n: 0, label: 'ATTENTE CONFIRMATION HTF', detail: cf ? 'signaux BUY et SELL sur la même bougie' : '' }; return; }
    if (!r.setup || r.setup.dir !== cf.dir) { st.setup = null; st.info = 'attente d’un setup ' + side; st.stage = { n: 0, label: 'HTF ' + side + ' · ATTENTE ENTRÉE ' + side, detail: cf.name + ' · ' + cf.tf }; return; }
    st.stage = Object.assign({}, r.stage, { detail: 'HTF ' + side + ' : ' + cf.name + ' ' + cf.tf + (r.stage.detail ? ' · ' + r.stage.detail : '') });
    const plan = r.plan; if (!plan || plan.dir !== cf.dir) return;
    // si le setup est confirmé mais qu'aucun ordre n'est envoyé : la raison s'affiche dans le panel et dans le journal (une seule fois par setup)
    const notSent = why => { st.info = why; st.stage = Object.assign({}, r.stage, { detail: (r.stage.detail ? r.stage.detail + ' · ' : '') + 'AUCUN ORDRE ENVOYÉ : ' + why }); if (this.noSendLog !== plan.id + why) { this.noSendLog = plan.id + why; this.log(sym + ' : setup ' + plan.type + ' ' + (plan.dir > 0 ? 'BUY' : 'SELL') + ' confirmé mais aucun ordre : ' + why); } };
    if (!this.active) return notSent('robot sur OFF (active-le avec le bouton power)');
    if (this.skip[plan.id]) return notSent('setup déjà traité');
    await this.place(sym, name, plan, t);
    if (this.ph[sym].phase === 'SCAN' && this.ph[sym].info && this.ph[sym].info !== r.reason) notSent(this.ph[sym].info);
  }
  async place(sym, name, plan, t) {
    const st = this.ph[sym], s = this.sess(), sp = s.specs[name], q = this.quote(name), S = plan.dir > 0, why = this.gate(sym), ssn = E.sessionAt(t);
    if (why) { st.info = why; return; }
    if (!q) { st.info = 'pas de prix'; return; }
    const bal = num(s.balance, 0), riskPct = this.riskNow(); let sz = this.sizing(sp, name, bal, riskPct, plan.slDist);
    if (!sz) { st.info = 'conversion de devise indisponible'; return; }
    if (this.prop.mode === 'PROP') {   // marge restante avant l'arrêt de sécurité : le lot est réduit, ou le trade est refusé
      const sn = this.propSnap(), al = sn ? PF.allowRisk(this.prop, sn, t) : null;
      if (al != null && sz.risk$ > al) { const p2 = Math.floor(al / Math.max(bal, 1e-9) * 100 * 0.98 * 1e4) / 1e4, sz2 = p2 > 0 ? this.sizing(sp, name, bal, p2, plan.slDist) : null; if (!sz2 || sz2.risk$ > al) { st.info = 'PROP FIRM : marge restante (' + r2(al) + ' $) trop petite pour ce trade (risque ' + r2(sz.risk$) + ' $)'; return; } sz = sz2; }
    }
    if (this.prop.mode === 'PROP') {   // LEVIER : la marge requise (lot × contrat × prix ÷ levier) ne dépasse jamais 90 % de l'équité
      const sn2 = this.propSnap(), lev = this.prop.rules.levOn === false ? 0 : this.prop.rules.leverage > 0 ? this.prop.rules.leverage : (sn2 && sn2.leverage) || 0, rate2 = s._quoteToDeposit(name), eq2 = sn2 ? sn2.equity : bal;
      if (lev > 0 && rate2 > 0 && q.ask > 0) {
        const maxLots = (eq2 * 0.9 * lev) / (this.unitsPerLot(sp) * q.ask * rate2), step = sp.lotStep || 0.01, cap = Math.floor(maxLots / step + 1e-9) * step;
        if (sz.lots > cap) { if (cap < (sp.minLot || 0.01)) { st.info = 'PROP FIRM : levier 1:' + lev + ' insuffisant pour le lot minimal'; return; } const per2 = plan.slDist * this.unitsPerLot(sp) * rate2; sz = { lots: Math.round(cap * 1e6) / 1e6, risk$: r2(cap * per2), realPct: r2(bal > 0 ? cap * per2 / bal * 100 : 0), minLotForced: false, levCap: true }; }
      }
    }
    // TOUJOURS 2 positions (position 1 → TP1, position 2 → TP2) : le risque du setup est partagé en 2 ; chaque position a au moins le lot minimal
    const netted = s.accountType === 1 || s.accountType === 'NETTED', minL = sp.minLot || 0.01, stepL = sp.lotStep || 0.01;
    let leg = Math.floor((sz.lots / 2) / stepL + 1e-9) * stepL, forced = !!sz.minLotForced; if (leg < minL - 1e-9) { leg = minL; forced = true; } leg = Math.round(leg * 1e6) / 1e6;
    const total = Math.round(leg * 2 * 1e6) / 1e6, k2 = sz.lots > 0 ? total / sz.lots : 2, risk$ = r2(sz.risk$ * k2), realPct = r2(sz.realPct * k2);
    if (this.prop.mode === 'PROP') { const sn3 = this.propSnap(), al3 = sn3 ? PF.allowRisk(this.prop, sn3, t) : null; if (al3 != null && risk$ > al3 + 1e-9) { st.info = 'PROP FIRM : 2 positions au lot minimal = ' + risk$ + ' $ de risque > marge restante (' + r2(al3) + ' $)'; return; } }
    const id = 'S' + sym.slice(0, 3) + t.toString(36), px = x => Number(Number(x).toFixed(sp.digits)); let legVol = s._volume(sp, leg); if (sp.maxVolume > 0) legVol = Math.min(legVol, sp.maxVolume);
    const vol = legVol * 2, partVol = netted ? legVol : 0;   // NETTED : 1 position (volume total, TP2) et le robot ferme legVol à TP1 ; sinon 2 ordres séparés (position 1 → TP1, position 2 → TP2)
    // PAS d'ordre limit : continuation = entrée marché tout de suite ; reversal = on surveille le prix et on entre AU MARCHÉ dès qu'il touche l'OB M1
    const touchedNow = plan.type !== 'CONTINUATION' && (S ? q.ask <= plan.entry : q.bid >= plan.entry), go = plan.type === 'CONTINUATION' || touchedNow, expire = Math.min(t + this.config.expireMin * 60000, ssn ? ssn.endT : Infinity);   // la surveillance s'arrête à la fin de la session
    Object.assign(st, { conf: this.conf && { name: this.conf.name, tf: this.conf.tf }, id, planId: plan.id, planObj: plan, type: plan.type, dir: S ? 'BUY' : 'SELL', entry: px(plan.entry), sl: px(plan.sl), tp1: px(plan.tp1), cancelPx: px(plan.cancelPx), abortPx: plan.abortPx != null ? px(plan.abortPx) : null, expireAt: expire, watch: !go, name: name, tp: px(plan.tp), rr: plan.rr, slDist: plan.slDist, tp1Dist: plan.tp1Dist, tpDist: plan.tpDist, partVol, netted, lots: total, legLots: leg, risk$, riskPct: riskPct, realRiskPct: realPct, minLotForced: forced, volume: vol, realized: 0, gotClose: false, nClose: 0, legs: 0, beDone: false, closing: null, closePx: null, phase: 'PENDING', sentAt: t });
    this.skip[plan.id] = true;   // un setup n'est tenté qu'une seule fois
    st.legsPlan = netted ? [{ L: 'A', v: vol, tp: px(plan.tp), d: plan.tpDist }] : [{ L: 'A', v: legVol, tp: px(plan.tp1), d: plan.tp1Dist }, { L: 'B', v: legVol, tp: px(plan.tp), d: plan.tpDist }];   // A = position 1 (TP1) · B = position 2 (TP2) ; NETTED : 1 position (TP2) + partiel à TP1
    if (!go) {
      st.info = 'OB M1 ' + (plan.ob1 ? px(plan.ob1.lo) + ' – ' + px(plan.ob1.hi) : '') + ' · entrée marché dès que le prix touche ' + st.entry;
      this.log(`${sym} : ${plan.type} ${st.dir} en surveillance · entrée MARCHÉ au toucher de ${st.entry} · SL ${st.sl} · TP1 ${st.tp1} · TP2 ${st.tp} · 2 × ${leg} lot · risque ${realPct} %${forced ? ' (lot minimal ×2 : risque plus élevé que prévu)' : ''}`);
    } else await this.sendLegs(sym);
    this.save();
  }
  /** envoie les positions AU MARCHÉ : TOUJOURS 2 positions (position 1 → TP1, position 2 → TP2) ; compte NETTED : 1 position de volume total avec TP2, le robot encaisse la moitié à TP1 */
  async sendLegs(sym) {
    const st = this.ph[sym], s = this.sess(), name = st.name || this.resolve(sym), sp = s.specs[name], S = st.dir === 'BUY', id = st.id;
    st.watch = false; st.sentAt = this.now(); st.legs = 0;
    const base = (L, v) => ({ ctidTraderAccountId: s.accountId, symbolId: sp.symbolId, tradeSide: S ? 1 : 2, volume: v, label: this.label, comment: id + L });
    try {
      for (const g of st.legsPlan) { await s.client.request(PT.NEW_ORDER_REQ, Object.assign(base(g.L, g.v), { orderType: 1, relativeStopLoss: s._grid(sp, st.slDist), relativeTakeProfit: s._grid(sp, g.d) })); st.legs++; }
      st.info = st.legs + ' position(s) envoyée(s) au marché';
      this.log(`${sym} : ${st.type} ${st.dir} MARCHÉ · SL ${st.sl} · ` + (st.legsPlan.length > 1 ? `position 1 → TP1 ${st.tp1} · position 2 → TP2 (1:${st.rr}) ${st.tp} + BE à TP1` : `compte NETTED : 1 position (volume total) → TP2 ${st.tp} · à TP1 ${st.tp1} : encaisse ${Math.round(st.partVol / st.volume * 100)} % + BE`) + ` · 2 × ${st.legLots} lot (${st.lots} au total) · risque ${st.realRiskPct} %${st.minLotForced ? ' (lot minimal ×2 : risque plus élevé que prévu)' : ''}`);
    } catch (er) {
      this.log(sym + ' : ordre refusé (position ' + (st.legs + 1) + ') : ' + (er && er.message));
      if (st.legs === 0) { st.phase = 'SCAN'; st.info = 'ordre refusé'; }
      else st.info = 'position 2 refusée : seule la position 1 est active';
    }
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
  async closePos(p, vol) { const s = this.sess(); try { await s.client.request(PT.CLOSE_POSITION_REQ, { ctidTraderAccountId: s.accountId, positionId: Number(p.id), volume: vol > 0 ? vol : p.volume }); return true; } catch (e) { this.log('clôture ' + p.id + ' : ' + (e && e.message)); return false; } }
  /** BE : SL de la position à son prix d'entrée (le TP ne change pas) */
  async amendBE(sym, p) {
    const st = this.ph[sym], s = this.sess(), sp = s.specs[st.name || ''] || s.specs[this.resolve(sym)];
    try { await s.client.request(PT.AMEND_POSITION_SLTP_REQ, { ctidTraderAccountId: s.accountId, positionId: Number(p.id), stopLoss: Number(Number(p.price).toFixed(sp.digits)), takeProfit: p.tp || st.tp }); return true; }
    catch (e) { this.log(sym + ' : BE impossible : ' + (e && e.message)); return false; }
  }
  async manage(sym) {
    const st = this.ph[sym], t = this.now(), pa = this.live.positions.find(x => x.comment === st.id + 'A'), pb = this.live.positions.find(x => x.comment === st.id + 'B'), pf = pa || pb, anyOrd = this.mine(st, this.live.orders).length > 0, q = this.quote(st.name || this.resolve(sym) || ''), S = st.dir === 'BUY';
    if (st.phase === 'PENDING' && st.watch) {   // surveillance de l'OB M1 : aucun ordre chez le broker
      if (!q) return;
      if (t > st.expireAt) { await this.cancelPending(sym, 'fin de session : OB M1 non touché'); return; }
      if (st.abortPx != null && (S ? q.bid > st.abortPx : q.ask < st.abortPx)) { await this.cancelPending(sym, 'le prix a cassé le ' + (S ? 'pique' : 'creux') + ' M1 sans toucher l’OB M1 → continuation'); return; }
      if (st.cancelPx != null && (S ? q.bid >= st.cancelPx : q.ask <= st.cancelPx)) { await this.cancelPending(sym, 'le prix est parti à 50 % du setup sans toucher l’OB M1'); return; }
      if (S ? q.ask <= st.entry : q.bid >= st.entry) await this.sendLegs(sym);   // OB M1 touché → entrée marché
      return;
    }
    if (st.phase === 'PENDING') {
      if (pf) {
        st.phase = 'OPEN'; st.openedAt = t; st.lastSeen = t; st.fill = pf.price;
        { const d5 = x => Number(x.toFixed(5)); st.entry = st.fill; st.sl = d5(S ? st.fill - st.slDist : st.fill + st.slDist); st.tp1 = d5(S ? st.fill + st.tp1Dist : st.fill - st.tp1Dist); st.tp = d5(S ? st.fill + st.tpDist : st.fill - st.tpDist); }
        const k = sym + '|' + this.dayKey(); this.counts[k] = (this.counts[k] || 0) + 1;
        if (st.planObj) this.skip['Z|' + st.planObj.dir + '|' + st.planObj.bosT] = true;   // cette zone a donné son trade : il faut une nouvelle zone
        st.info = 'position ouverte'; this.log(`${sym} : ${st.dir} ouvert @ ${st.fill} (SL ${st.sl} · position 1 → TP1 ${st.tp1} · position 2 → TP2 ${st.tp})`); this.save(); return;
      }
      if (!anyOrd && t - st.sentAt > 8000) { st.phase = 'SCAN'; st.info = 'ordre expiré / annulé'; st.planObj = null; this.save(); return; }
      if (anyOrd && q && st.cancelPx != null && (S ? q.bid >= st.cancelPx : q.ask <= st.cancelPx)) await this.cancelPending(sym, 'le prix est parti à 50 % du setup sans remplir l’ordre');
      return;
    }
    if (st.phase !== 'OPEN' && st.phase !== 'BE') return;
    const alive = this.mine(st, this.live.positions);
    if (!alive.length) { if ((st.nClose || 0) < (st.legs || 1) && t - (st.lastSeen || t) < 4000) return; return this.finish(sym); }   // plus aucune position : on attend les événements de clôture, puis on termine
    st.lastSeen = t;
    // BE : dès que TP1 est atteint (position 1 encaissée à son TP), le SL de la position 2 (celle qui vise TP2) passe à l'entrée ; compte NETTED (1 position) : le SL passe à l'entrée et la moitié du volume est encaissée à TP1
    const two = (st.legs || 0) >= 2, runner = two ? pb : pa, reached = q && (S ? q.bid >= st.tp1 : q.ask <= st.tp1), aGone = two && !pa && !!pb;
    if (!st.beDone && !st.busyBe && runner && (reached || aGone)) {
      st.busyBe = true;
      try {
        if (await this.amendBE(sym, runner)) {
          st.beDone = true; st.phase = 'BE'; this.log(sym + ' : TP1 atteint → BE (SL de ' + (two ? 'la position 2' : 'la position') + ' à l’entrée)');
          if (!two && st.partVol > 0 && pa) {   // compte NETTED : la position 1 est encaissée par une clôture partielle à TP1
            const ok = await this.closePos(pa, st.partVol); st.partDone = ok;
            this.log(sym + (ok ? ' : position 1 encaissée à TP1 (clôture partielle de ' + Math.round(st.partVol / st.volume * 100) + ' %)' : ' : clôture partielle impossible (BE conservé)'));
          }
          st.info = two ? 'TP1 atteint : position 1 encaissée · BE actif sur la position 2 (vise TP2)' : (st.partDone ? 'TP1 atteint : position 1 encaissée (partiel) · BE actif (vise TP2)' : 'TP1 atteint : BE actif (vise TP2)'); this.save();
        }
      } finally { st.busyBe = false; }
    }
  }
  finish(sym) {
    const st = this.ph[sym], net = r2(st.realized || 0), R = st.risk$ > 0 ? Math.round(net / st.risk$ * 100) / 100 : 0;
    const nearTp = st.closePx != null && Math.abs(st.closePx - st.tp) <= Math.max(0.15 * st.slDist, 0.05 * st.tpDist);
    let res;
    if (st.closing) res = 'MANUEL';
    else if (nearTp) res = 'TP';
    else if (st.beDone) res = 'BE';
    else res = net > 0 ? 'BE' : 'SL';
    const S = this.stats, SY = S.bySymbol[sym] || (S.bySymbol[sym] = { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 });
    [S, SY].forEach(x => { x.trades = (x.trades || 0) + 1; x.pnl = r2((x.pnl || 0) + net); x.rTotal = r2((x.rTotal || 0) + R); if (res === 'TP') x.tp = (x.tp || 0) + 1; else if (res === 'BE') x.be = (x.be || 0) + 1; else if (res === 'SL') x.sl = (x.sl || 0) + 1; });
    this.day.pnl = r2((this.day.pnl || 0) + net); if (this.kind === 'PROP') PF.onTrade(this.prop, net, this.now());
    const exit = res === 'TP' ? st.tp : res === 'SL' ? st.sl : st.closePx;
    const pips = exit != null ? Math.round((st.dir === 'BUY' ? exit - st.entry : st.entry - exit) / E.pairSpec(sym).pip) : null;
    this.history.unshift({ conf: st.conf || null, tp1: st.tp1, pips, symbol: sym, type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp: st.tp, rr: st.rr, lots: st.lots, openedAt: st.openedAt, closedAt: this.now(), res: res === 'TP' ? 'TP1 + TP2' : res === 'BE' ? 'TP1 + BE' : res, r: R, pnl: net });
    this.log(`${sym} : clôturé → ${res === 'TP' ? 'TP1 + TP2' : res === 'BE' ? 'TP1 + BE' : res} ${net >= 0 ? '+' : ''}${net} $`);
    if (res === 'SL') { this.day.sl = (this.day.sl || 0) + 1; if (this.day.sl >= 2) { this.day.stop = true; this.log(sym + ' : 2 SL aujourd’hui → plus de trade jusqu’à demain (UTC)'); } }
    if (res === 'SL' || res === 'TP' || res === 'BE') this.log(sym + ' : trade fermé (' + res + ') → attente d’une NOUVELLE zone (cassure M5 après la clôture, ni ancienne zone ni sens opposé immédiat)');
    this.lastCloseT = this.now();   // la prochaine zone doit être NOUVELLE (cassure M5 après cette clôture) : pas de re-entrée immédiate sur une ancienne zone / dans l'autre sens
    this.ph[sym] = { phase: 'SCAN', info: 'en attente d’une zone vaovao (cassure M5 après la clôture)', name: st.name }; this.save();
  }
  async tick() {
    if (this.busy || !this.ready) return; this.busy = true;
    try {
      if (!this.connected()) return;
      this.attach(); const s = this.sess(), t = this.now(), dk = this.dayKey();
      if (this.day.date !== dk) { this.day = { date: dk, startBalance: num(s.balance, null), pnl: 0, stop: false, sl: 0 }; this.save(); }
      if (t - this.lastRef >= 2000) { this.lastRef = t; await this.refresh(); }
      this.propAutoSync();
      if (this.kind === 'PROP' && this.selected) await this.propCheck(t);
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
  /** pips en direct de la position ouverte */
  pipsNow(sym, st) {
    const q = st.phase !== 'PENDING' && st.name && this.quote(st.name); if (!q) return null;
    return Math.round((st.dir === 'BUY' ? q.bid - st.entry : st.entry - q.ask) / E.pairSpec(sym).pip);
  }
  /** dernier trade fermé : reste affiché tant qu'aucune NOUVELLE confirmation HTF n'est apparue */
  lastTrade(sym) {
    const h = this.history.find(x => x.symbol === sym);
    return h && h.tp1 != null && !(this.conf && this.conf.t > h.closedAt) ? h : null;
  }
  status() {
    const s = this.sess(), c = this.connected(), SY = this.stats.bySymbol, cfg = this.config;
    const pairs = cfg.symbols.map(sym => {
      const st = this.ph[sym] || { phase: 'SCAN', info: '' }, y = SY[sym] || { trades: 0, tp: 0, be: 0, sl: 0, pnl: 0 }, live = st.phase === 'PENDING' || st.phase === 'OPEN' || st.phase === 'BE';
      const stg = st.stage || { n: -1, label: 'ANALYSE', detail: '' };
      return { symbol: sym, broker: st.name || null, phase: st.phase, state: st.phase === 'SCAN' ? stg.label : (st.phase === 'PENDING' && st.watch ? 'ATTENTE DU TOUCHER DE L’OB M1 · ENTRÉE MARCHÉ' : st.phase === 'PENDING' && st.type === 'CONTINUATION' ? 'CONTINUATION · POSITION EN COURS D’OUVERTURE' : (STATE_LABEL[st.phase] || st.phase)), stage: stg, info: st.phase === 'SCAN' ? (stg.detail || st.info || '') : (st.info || ''), price: st.price || null,
        setup: st.setup ? { dir: st.setup.dir === 1 ? 'BUY' : 'SELL', level: st.setup.level, ob5: st.setup.ob5, touched: st.setup.touched } : null,
        trade: live ? { type: st.type, dir: st.dir, entry: st.entry, sl: st.sl, tp1: st.tp1, tp: st.tp, rr: st.rr, conf: st.conf || null, pips: this.pipsNow(sym, st), lots: st.lots, partVol: st.partVol || 0, split: true, netted: !!st.netted, lot1: st.legLots, lot2: st.legLots, risk$: st.risk$, riskPct: st.riskPct, realRiskPct: st.realRiskPct, minLotForced: !!st.minLotForced, beDone: !!st.beDone } : null, cancellable: live, last: live ? null : this.lastTrade(sym),
        today: this.counts[sym + '|' + this.dayKey()] || 0,
        stats: { trades: y.trades, tp: y.tp, be: y.be, sl: y.sl, winTp: y.trades ? Math.round(y.tp / y.trades * 1000) / 10 : 0, winBe: y.trades ? Math.round((y.tp + y.be) / y.trades * 1000) / 10 : 0, rTotal: r2(y.rTotal || 0), pnl: y.pnl } };
    });
    const S = this.stats, tot = { trades: S.trades || 0, tp: S.tp || 0, be: S.be || 0, sl: S.sl || 0, pnl: S.pnl || 0, rTotal: r2(S.rTotal || 0) }; tot.winTp = tot.trades ? Math.round(tot.tp / tot.trades * 1000) / 10 : 0; tot.winBe = tot.trades ? Math.round((tot.tp + tot.be) / tot.trades * 1000) / 10 : 0;
    const job = Object.values(this.jobs).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0] || null;
    const nowT = this.now(), ssn = E.sessionAt(nowT), nx = E.nextSession(nowT), rules = { maxPerDay: cfg.maxTradesPerDay, today: this.counts['XAUUSD|' + this.dayKey()] || 0, session: ssn ? ssn.name : null, sessionEndT: ssn ? ssn.endT : null, next: nx ? { name: nx.name, startT: nx.startT } : null, stopped: !!(this.day && this.day.stop), sl: (this.day && this.day.sl) || 0 };
    const sn = c ? this.propSnap() : null, prop = { rules: this.prop.rules, view: sn ? PF.view(this.prop, sn, nowT) : null, started: this.prop.st.initial != null, locked: this.prop.st.locked ? this.prop.st.locked.msg : null };
    return { ok: true, mode: this.prop.mode, prop, rules, active: this.active, connected: c, state: !c ? 'CTRADER NON CONNECTÉ' : this.active ? 'ROBOT ACTIF' : 'ARRÊTÉ', balance: c ? num(s.balance, null) : null, config: cfg, dayPnl: this.day.pnl || 0, backtestAt: this.btAt, btMeta: this.btMeta || null, pairs, total: tot, history: this.history.slice(0, 50), logs: this.logs.slice(0, 40), job: job ? { id: job.id, status: job.status, progress: job.progress, msg: job.msg, error: job.error } : null, rows: this.btRows };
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
        const syms = this.config.symbols, weeks = (to - from) / (7 * 86400000), prep = {}, sim = {}, simRes = {}, c = this.config, gapWarn = [];
        for (let i = 0; i < syms.length; i++) {
          const sym = syms[i], name = this.resolve(sym); if (!name) throw new Error('symbole introuvable chez le broker : ' + sym);
          const m1 = (await s.fetchHistory(name, 1, from - 4 * 86400000, to, f => { job.progress = 0.7 * (i + f) / syms.length; job.msg = sym + ' : historique M1'; })).filter(b => b.t + E.M1 <= to);
          const gp = gapsOf(m1, from, to); if (gp.length) gapWarn.push(sym + ' : ' + gp.map(g => iso(g.a) + ' → ' + iso(g.b) + ' (' + Math.round((g.b - g.a) / DAY) + ' j)').join(', '));
          if (m1.length < 2000) throw new Error('historique M1 trop court pour ' + sym + ' (' + m1.length + ' bougies)');
          prep[sym] = E.prep(sym, E.agg(m1, E.M5, to), m1, { maxAgeH: c.maxAgeH });
          const sp = s.specs[name], rate = s._quoteToDeposit(name) || 1;
          sim[sym] = { capital, riskPct, perLotPerPrice: this.unitsPerLot(sp) * rate, minLot: sp.minLot || 0.01, lotStep: sp.lotStep || 0.01, maxLot: sp.maxLot || 1e9, part: c.part };
        }
        job.msg = 'simulation'; await sleep(5);
        let all = []; const per = {};
        for (const sym of syms) {
          const tr = E.backtest(prep[sym], Object.assign({}, this.decCfg(), { from, to })); simRes[sym] = E.pnlOf(tr, sim[sym]); all = all.concat(tr); per[sym] = E.statsOf(tr, weeks);   // solde simulé réellement (lot recalculé sur le solde courant)
        }
        const first = syms[0], base = Object.assign({}, this.decCfg()), V = [{ label: 'Réglage actuel', ov: {}, base: true }, { label: 'Sans aucun filtre (SL max 100 · 02 h permise)', ov: { slMaxPips: 100, skipHours: [] } }, { label: '+ bias M15', ov: { biasM15: true } }, { label: 'Sans Asie', ov: { sessOff: ['ASIE'] } }, { label: 'New York seulement', ov: { sessOff: ['ASIE', 'LONDON'] } }, { label: 'London + NY + bias M15', ov: { sessOff: ['ASIE'], biasM15: true } }, { label: 'SL max 65 pips', ov: { slMaxPips: 65 } }, { label: 'TP1 à 33 % du chemin', ov: { tp1At: 0.33 } }, { label: 'RR 1:2', ov: { rrCont: 2, rrRev: 2 } }, { label: 'RR 1:4', ov: { rrCont: 4, rrRev: 4 } }], variants = [];
        for (let vi = 0; vi < V.length; vi++) { job.msg = 'variantes ' + (vi + 1) + '/' + V.length; job.progress = 0.75 + 0.24 * vi / V.length; await sleep(5); const x = E.variantOf(prep[first], base, V[vi].ov, sim[first], from, to); x.label = V[vi].label; x.base = !!V[vi].base; variants.push(x); }
        const rows = [{ rr: c.rrCont, rrCont: c.rrCont, rrRev: c.rrRev, total: E.statsOf(all, weeks), per, sim: simRes[first] || null, months: E.monthsOf(all, from, to, capital), diag: E.diagOf(all, from, to), variants }]; job.progress = 1;
        const tradesCsv = all.map(x => ({ t: new Date(x.t).toISOString().slice(0, 16).replace('T', ' '), session: x.session, type: x.type, dir: x.dir > 0 ? 'BUY' : 'SELL', res: x.res, R: x.R, Rlot: x.Rlot, lot: x.lot, pnl: x.pnl, bal: x.bal, slPips: x.slPips }));
        this.btRows = rows; this.btAt = this.now(); this.btMeta = { days, capital, risk: riskPct, from: iso(from), to: iso(to - 1) };
        job.result = { rows: [Object.assign({}, rows[0], { trades: tradesCsv })], meta: this.btMeta, note: (gapWarn.length ? '⚠ DONNÉES M1 INCOMPLÈTES du broker (' + gapWarn.join(' ; ') + ') : aucun trade possible là, le résultat ne couvre pas toute la période · ' : '') + 'Filtres : SL max ' + c.slMaxPips + ' pips' + ((c.skipHours || []).length ? ' · pas de trade à ' + c.skipHours.map(h => h + ':00').join(', ') + ' UTC' : '') + ((c.sessOff || []).length ? ' · sessions off : ' + c.sessOff.join(', ') : '') + (c.biasM15 ? ' · bias M15' : '') + ' · Solde de départ ' + capital + ' $ (simulation réelle : lot recalculé sur le solde courant, lot minimal du broker, le solde ne passe pas sous 0) · risque ' + riskPct + ' % par trade · TOUJOURS 2 positions (risque partagé en 2, chacune au moins le lot minimal' + (simRes[first] && simRes[first].forcedMinLot ? ' → lot minimal imposé sur ' + simRes[first].forcedMinLot + ' trades : risque réel plus élevé' : '') + ') : position 1 → TP1 = 50 % du chemin, position 2 → TP2 = RR 1:3, BE sur la position 2 dès TP1 · R = risque total du trade · ' + period + ' · swing M5 : low = mèche la plus basse, high = mèche la plus haute après lui (cassure par clôture) · sessions Asie 00–07 + London 07–11 + New York 12:30–16 (UTC) · max 4 trades/jour · 1 trade par zone (après TP/BE/SL : nouvelle zone) · une seule direction par session (1re cassure M5) · 2 SL dans la journée = stop jusqu’à demain · spread inclus, commission non incluse · TP1 + BE = gagnant. Simulation : peut être plus belle que la réalité.' };
        job.status = 'done'; job.progress = 1; job.msg = 'terminé · ' + period;
        this.log('backtest terminé : ' + period); this.save();
      } catch (e) { job.status = 'error'; job.error = String(e && e.message || e).slice(0, 200); this.log('backtest : ' + job.error); }
    })();
    return { ok: true, id };
  }
  backtestGet(id) { const j = this.jobs[id]; return j ? Object.assign({ ok: true }, j) : { ok: false, error: 'backtest introuvable' }; }
}

/** un utilisateur = 2 robots totalement séparés (ROBOT / PROP FIRM) ; seul le mode choisi analyse et ouvre des trades */
class UserModes {
  constructor(o) { this.r = new UserScalp(Object.assign({ kind: 'ROBOT' }, o)); this.p = new UserScalp(Object.assign({ kind: 'PROP' }, o)); }
  get mode() { return this.r.selMode === 'PROP' ? 'PROP' : 'ROBOT'; }
  get cur() { this.adopt(); return this.mode === 'PROP' ? this.p : this.r; }
  /** une seule fois : reprend les règles et le suivi PROP FIRM de l'ancien état commun */
  adopt() {
    const r = this.r, p = this.p; if (this.done || !r.ready || !p.ready || p._remoteErr) return; this.done = true;
    if (p.savedAt) return;
    p.prop = PF.load(JSON.parse(JSON.stringify(r.prop))); p.prop.mode = 'PROP'; p.active = r.legacyActive === true; p.save();
  }
  setMode(m) {
    m = m === 'PROP' ? 'PROP' : 'ROBOT'; const old = this.cur; if (m === this.mode) return { ok: true, mode: m, active: old.active };
    old.active = false;
    Object.keys(old.ph).forEach(k => { if (old.ph[k].phase === 'PENDING' && old.ph[k].watch) old.ph[k] = { phase: 'SCAN', info: 'annulé : changement de mode', name: old.ph[k].name }; });
    old.log('mode ' + old.kind + ' désactivé'); old.save();
    this.r.selMode = m; this.r.save(); const n = this.cur; n.active = false; n.log('mode ' + (m === 'PROP' ? 'PROP FIRM' : 'ROBOT') + ' choisi · réactiver avec « Activer »'); n.save();
    return { ok: true, mode: m, active: false };
  }
  setActive(on) { return this.cur.setActive(on); }
  setProp(src) { this.adopt(); return this.p.setProp(src); }
  propReset(next) { this.adopt(); return this.p.propReset(next); }
  setConfig(src) { return this.r.setConfig(src); }
  resetStats() { return this.cur.resetStats(); }
  cancel(sym) { return this.cur.cancel(sym); }
  closeAll(why) { return this.cur.closeAll(why); }
  backtestStart(P) { return this.cur.backtestStart(P); }
  backtestGet(id) { return this.cur.backtestGet(id); }
  status() { const x = this.cur, st = x.status(); st.config = this.r.config; return st; }
  async tick() {
    const c = this.cur;
    for (const u of [this.r, this.p]) {
      u.selected = u === c;
      const open = Object.values(u.ph).some(s => s.phase === 'PENDING' || s.phase === 'OPEN' || s.phase === 'BE');   // trade encore ouvert de l'autre mode : seulement suivi (SL / TP / BE)
      if (u.selected || open) await u.tick();
    }
  }
  async emergency() { for (const u of [this.r, this.p]) { u.active = false; u.save(); try { await u.closeAll('ARRÊT D\'URGENCE'); } catch (e) { /* ignore */ } } }
}

module.exports = function createSmc({ manager, dataRoot }) {
  const users = new Map();
  const get = uid => { if (!users.has(uid)) users.set(uid, new UserModes({ userId: uid, dataRoot, manager })); return users.get(uid); };
  const emergencyStop = async uid => { await get(uid).emergency(); return { ok: true }; };
  return {
    get, emergencyStop,
    tickAll: async () => { for (const u of users.values()) await u.tick(); },
    start: ids => {
      const all = new Set(ids || []);
      try { fs.readdirSync(dataRoot).forEach(f => { const m = /^scalp-([A-Za-z0-9_-]+)\.json$/.exec(f); if (m) all.add(m[1]); }); } catch (e) { /* premier démarrage */ }
      all.forEach(id => get(id));
      if (store.enabled()) store.listUsers().then(list => list.filter(id => !id.startsWith('prop__')).forEach(id => get(id))).catch(e => console.error('[supabase] liste des utilisateurs :', e && e.message));
    },
    emergencyStopAll: async () => { for (const id of Array.from(users.keys())) await emergencyStop(id); return { ok: true }; }
  };
};
module.exports.DEFAULTS = DEFAULTS;
