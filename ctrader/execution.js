'use strict';
/**
 * JOURNAL TRADE — session cTrader en LECTURE SEULE (une par utilisateur).
 * Connexion OAuth, comptes, solde, equity, noms des symboles.
 * AUCUNE fonction d'ordre ici : rien n'est ouvert, modifié ni fermé sur le compte.
 */
const { CTraderClient, PT } = require('./client');
function mergeToken(tokens, userId, patch) {
  const current =
    typeof tokens.get === 'function'
      ? (tokens.get(userId) || {})
      : {};
  return {
    ...current,
    ...patch
  };
}
class CTraderSession {
  constructor({
    userId,
    oauth,
    tokens,
    clientId,
    clientSecret,
    WebSocketImpl,
    now = () => Date.now(),
    log = () => {}
  }) {
    Object.assign(this, {
      userId,
      oauth,
      tokens,
      clientId,
      clientSecret,
      WebSocketImpl,
      now,
      logf: log
    });
    this.client = null;
    this.status = 'DISCONNECTED';
    this.message = '';
    this.accounts = [];
    this.light = new Map();
    this.timers = [];
    this.backoff = 2000;
    this.stopped = true;
    this.moneyDigits = 2;
    this.depositAssetId = null;
    this.accountId = null;
    this.balance = null;
    this.equity = null;
    this.equityAt = 0;
    this.unrealized = {};
  }
  log(...a) {
    try {
      this.logf(
        '[ctrader:' + this.userId + ']',
        ...a.map(x =>
          typeof x === 'string'
            ? this.oauth.redact(x)
            : x
        )
      );
    } catch (_) {}
  }
  setStatus(status, message) {
    this.status = status;
    this.message = message || '';
  }
  publicStatus() {
    const token =
      this.tokens.get(this.userId) || {};
    return {
      status: this.status,
      message: this.message,
      accountId:
        token.accountId ||
        this.accountId ||
        null,
      isLive:
        !!token.isLive,
      accounts:
        this.accounts.map(a => ({
          accountId:
            String(a.ctidTraderAccountId),
          isLive:
            !!a.isLive,
          login:
            a.traderLogin || null,
          broker:
            a.brokerTitleShort || null
        })),
      leverage:
        this.leverage || null,
      brokerName:
        this.brokerNameTr || null,
      balance:
        this.balance,
      equity:
        this.equity
    };
  }
  async start() {
    this.stopped = false;
    try {
      await this._connectFlow();
      this.backoff = 2000;
    } catch (e) {
      this.log(
        'start:',
        e && e.message
      );
      this.setStatus(
        this.status === 'SELECT_ACCOUNT'
          ? 'SELECT_ACCOUNT'
          : 'ERROR',
        e && e.message
          ? e.message
          : 'Erreur cTrader'
      );
      if (
        this.status !== 'SELECT_ACCOUNT'
      ) {
        this._scheduleReconnect();
      }
    }
  }
  async stop() {
    this.stopped = true;
    this._clearTimers();
    if (this._rt) {
      clearTimeout(this._rt);
      this._rt = null;
    }
    if (this.client) {
      try {
        await this.client.close();
      } catch (_) {}
      this.client = null;
    }
    this.setStatus(
      'DISCONNECTED',
      'session arrêtée'
    );
  }
  _clearTimers() {
    this.timers.forEach(t => {
      try {
        clearInterval(t);
      } catch (_) {}
    });
    this.timers = [];
  }
  _scheduleReconnect() {
    if (
      this.stopped ||
      this._rt
    ) {
      return;
    }
    this._rt = setTimeout(
      async () => {
        this._rt = null;
        if (!this.stopped) {
          await this.start();
        }
      },
      this.backoff
    );
    if (this._rt.unref) {
      this._rt.unref();
    }
    this.backoff =
      Math.min(
        this.backoff * 2,
        60000
      );
  }
  async _ensureTokens() {
    let t =
      this.tokens.get(this.userId);
    if (
      !t ||
      !t.accessToken
    ) {
      throw Object.assign(
        new Error(
          'cTrader non autorisé : connecter le compte (OAuth)'
        ),
        {
          fatal: true
        }
      );
    }
    /*
     * Un vrai token OAuth (production) a TOUJOURS une date d'expiration (~30 jours).
     * Sans expiresAt = jeton Playground / sandbox (copié à la main) : Spotware le refuse
     * en production -> on le supprime et on force une vraie autorisation OAuth.
     */
    if (!t.expiresAt) {
      try { this.tokens.remove(this.userId); } catch (_) {}
      throw Object.assign(
        new Error(
          'Jeton sandbox/Playground détecté et supprimé : reconnecter via « Connect cTrader » (OAuth production)'
        ),
        {
          fatal: true
        }
      );
    }
    /*
     * Refresh préventif.
     *
     * On conserve TOUS les autres champs du token :
     * accountId, isLive, etc.
     */
    if (
      t.refreshToken &&
      t.expiresAt &&
      t.expiresAt - this.now()
        < 2 * 86400000
    ) {
      try {
        const n =
          await this.oauth.refresh(
            t.refreshToken
          );
        this.tokens.set(
          this.userId,
          mergeToken(
            this.tokens,
            this.userId,
            {
              accessToken:
                n.accessToken,
              refreshToken:
                n.refreshToken ||
                t.refreshToken,
              expiresAt:
                n.expiresAt
            }
          )
        );
        t =
          this.tokens.get(
            this.userId
          );
      } catch (e) {
        // Refresh raté : on garde le token actuel (peut encore être valide) au lieu de tout bloquer
        this.log('refresh préventif:', e && e.message);
      }
    }
    return t;
  }
  async listAccounts(accessToken) {
    for (
      const env of [
        'live',
        'demo'
      ]
    ) {
      const c =
        new CTraderClient({
          env,
          clientId:
            this.clientId,
          clientSecret:
            this.clientSecret,
          WebSocketImpl:
            this.WebSocketImpl
        });
      try {
        await c.connect();
        const r =
          await c.request(
            PT.ACCOUNTS_BY_TOKEN_REQ,
            {
              accessToken
            }
          );
        await c.close();
        const list =
          (
            r &&
            r.payload &&
            r.payload.ctidTraderAccount
          ) || [];
        if (list.length) {
          return list;
        }
      } catch (e) {
        try {
          await c.close();
        } catch (_) {}
        this.log(
          'listAccounts',
          env,
          e && e.message
        );
      }
    }
    return [];
  }
  async selectAccount(accountId) {
    const a =
      this.accounts.find(
        x =>
          String(
            x.ctidTraderAccountId
          ) === String(accountId)
      );
    if (!a) {
      throw new Error(
        'compte inconnu (autoriser puis lister les comptes)'
      );
    }
    /*
     * IMPORTANT :
     * on garde accessToken,
     * refreshToken et expiresAt.
     */
    this.tokens.set(
      this.userId,
      mergeToken(
        this.tokens,
        this.userId,
        {
          accountId:
            String(
              a.ctidTraderAccountId
            ),
          isLive:
            !!a.isLive
        }
      )
    );
    await this.stop();
    await this.start();
    return this.publicStatus();
  }
  async _connectFlow() {
    this._clearTimers();
    if (this.client) {
      try {
        await this.client.close();
      } catch (_) {}
      this.client = null;
    }
    this.setStatus(
      'CONNECTING',
      'connexion à cTrader…'
    );
    let t =
      await this._ensureTokens();
    /*
     * Aucun compte sélectionné :
     * récupérer les comptes liés au token.
     */
    if (!t.accountId) {
      this.accounts =
        await this.listAccounts(
          t.accessToken
        );
      if (!this.accounts.length) {
        throw new Error(
          'aucun compte cTrader accessible avec cette autorisation'
        );
      }
      /*
       * Plusieurs comptes :
       * laisser l'utilisateur choisir.
       */
      if (
        this.accounts.length > 1
      ) {
        this.setStatus(
          'SELECT_ACCOUNT',
          'plusieurs comptes : choisir le compte de trading'
        );
        throw Object.assign(
          new Error(
            'choisir le compte de trading'
          ),
          {
            fatal: true
          }
        );
      }
      /*
       * UN SEUL COMPTE.
       *
       * IMPORTANT :
       * merge avec le token existant.
       */
      const account =
        this.accounts[0];
      this.tokens.set(
        this.userId,
        mergeToken(
          this.tokens,
          this.userId,
          {
            accountId:
              String(
                account.ctidTraderAccountId
              ),
            isLive:
              !!account.isLive
          }
        )
      );
      t =
        this.tokens.get(
          this.userId
        );
    }
    if (
      !t ||
      !t.accessToken
    ) {
      throw new Error(
        'accessToken cTrader absent après sélection du compte'
      );
    }
    const accId =
      Number(t.accountId);
    if (
      !Number.isFinite(accId) ||
      accId <= 0
    ) {
      throw new Error(
        'ctidTraderAccountId invalide'
      );
    }
    const c =
      this.client =
        new CTraderClient({
          env:
            t.isLive
              ? 'live'
              : 'demo',
          clientId:
            this.clientId,
          clientSecret:
            this.clientSecret,
          WebSocketImpl:
            this.WebSocketImpl
        });
    c.on(
      'message',
      m => {
        try {
          this._onEvent(m);
        } catch (e) {
          this.log(
            'event',
            e && e.message
          );
        }
      }
    );
    c.on(
      'disconnected',
      () => {
        if (
          this.stopped ||
          c !== this.client
        ) {
          return;
        }
        this.setStatus(
          'DISCONNECTED',
          'connexion cTrader perdue : reconnexion…'
        );
        this._clearTimers();
        this._scheduleReconnect();
      }
    );
    await c.connect();
    /*
     * Account authentication.
     *
     * Le CTraderClient doit avoir effectué
     * l'application authentication pendant
     * sa connexion.
     */
    try {
      await c.request(
        PT.ACCOUNT_AUTH_REQ,
        {
          ctidTraderAccountId:
            accId,
          accessToken:
            t.accessToken
        }
      );
    } catch (e) {
      const code =
        String(
          e &&
          (
            e.code ||
            e.errorCode ||
            ''
          )
        ).toUpperCase();
      /*
       * Token expiré/invalide :
       * refresh puis nouvelle AccountAuth.
       */
      if (
        (
          code.includes('EXPIRED') ||
          code.includes('INVALID')
        ) &&
        t.refreshToken
      ) {
        const n =
          await this.oauth.refresh(
            t.refreshToken
          );
        this.tokens.set(
          this.userId,
          mergeToken(
            this.tokens,
            this.userId,
            {
              accessToken:
                n.accessToken,
              refreshToken:
                n.refreshToken ||
                t.refreshToken,
              expiresAt:
                n.expiresAt
            }
          )
        );
        t =
          this.tokens.get(
            this.userId
          );
        await c.request(
          PT.ACCOUNT_AUTH_REQ,
          {
            ctidTraderAccountId:
              accId,
            accessToken:
              t.accessToken
          }
        );
      } else {
        throw e;
      }
    }
    this.accountId =
      accId;
    await this._loadTrader();
    await this._loadSymbols();
    await this._refreshAccount();
    this.setStatus('CONNECTED', 'connecté');
    this.timers.push(
      setInterval(
        () => this._refreshAccount().catch(e => this.log('refresh', e && e.message)),
        5000
      )
    );
    this.timers.forEach(x => x.unref && x.unref());
    this.log('connecté, compte', accId, t.isLive ? 'LIVE' : 'DEMO');
  }
  async _loadTrader() {
    const r =
      await this.client.request(
        PT.TRADER_REQ,
        {
          ctidTraderAccountId:
            this.accountId
        }
      );
    const tr =
      r.payload.trader || {};
    this.moneyDigits =
      tr.moneyDigits != null
        ? Number(tr.moneyDigits)
        : 2;
    this.balance =
      Number(tr.balance) /
      Math.pow(
        10,
        this.moneyDigits
      );
    this.depositAssetId =
      tr.depositAssetId;
    this.leverage =
      Number(tr.leverageInCents) > 0
        ? Number(tr.leverageInCents) / 100
        : (Number(tr.maxLeverage) > 0 ? Number(tr.maxLeverage) : null);   // levier du compte (100 = 1:100)
    this.brokerNameTr =
      tr.brokerName || null;
  }
  /** noms des symboles (pour afficher la paire de chaque trade) */
  async _loadSymbols() {
    const r = await this.client.request(PT.SYMBOLS_LIST_REQ, { ctidTraderAccountId: this.accountId });
    this.light.clear();
    for (const s of (r.payload.symbol || [])) this.light.set(String(s.symbolId), s);
  }
  async _refreshAccount() {
    if (
      !this.client ||
      !this.client.ready
    ) {
      return;
    }
    const tr =
      await this.client.request(
        PT.TRADER_REQ,
        {
          ctidTraderAccountId:
            this.accountId
        }
      );
    const trader =
      tr.payload.trader || {};
    const md =
      trader.moneyDigits != null
        ? Number(trader.moneyDigits)
        : this.moneyDigits;
    const balance =
      Number(trader.balance) /
      Math.pow(10, md);
    let unreal = 0;
    const byPos = {};
    try {
      const u = await this.client.request(PT.UNREALIZED_PNL_REQ, { ctidTraderAccountId: this.accountId });
      const ud = u.payload.moneyDigits != null ? Number(u.payload.moneyDigits) : md;
      for (const x of (u.payload.positionUnrealizedPnL || [])) {
        const v = Number(x.netUnrealizedPnL) / Math.pow(10, ud);
        byPos[String(x.positionId)] = v;
        unreal += v;
      }
    } catch (e) {
      this.log('pnl latent', e && e.message);
      this.balance = balance;
      return;
    }
    this.moneyDigits = md;
    this.balance = balance;
    this.unrealized = byPos;
    this.equity = balance + unreal;
    this.equityAt = this.now();
  }
  _onEvent(m) {
    switch (m.payloadType) {
      case PT.TOKEN_INVALIDATED_EVENT:
        this.setStatus('ERROR', 'autorisation cTrader invalidée : renouvellement…');
        this._scheduleReconnect();
        break;
      case PT.CLIENT_DISCONNECT_EVENT:
      case PT.ACCOUNT_DISCONNECT_EVENT:
        this.setStatus('DISCONNECTED', 'session cTrader fermée par le serveur : reconnexion…');
        this._scheduleReconnect();
        break;
      default:
        break;
    }
  }
}
module.exports = { CTraderSession };
