'use strict';
/**
 * Stockage Supabase (REST, sans dépendance) — variables d'environnement (Render) : SUPABASE_URL, SUPABASE_KEY.
 * Table : scalp_state (user_id text primary key, data jsonb, updated_at timestamptz) — voir supabase.sql.
 * Les erreurs ne cassent jamais le robot : le fichier local (DATA_DIR) reste la sauvegarde de secours.
 * Les tokens cTrader ne passent PAS par ici.
 */
const BASE = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const KEY = String(process.env.SUPABASE_KEY || '').trim();
const TABLE = 'scalp_state';
const enabled = () => !!(BASE && KEY);
const headers = extra => {
  const h = Object.assign({ apikey: KEY, 'Content-Type': 'application/json' }, extra || {});
  if (/^eyJ/.test(KEY)) h.Authorization = 'Bearer ' + KEY;   // anciennes clés JWT ; les clés sb_publishable / sb_secret vont seulement dans « apikey »
  return h;
};
async function call(path, opt) {
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 10000);
  try {
    const r = await fetch(BASE + '/rest/v1/' + path, Object.assign({ signal: ac.signal }, opt));
    const txt = await r.text();
    if (!r.ok) throw new Error('Supabase ' + r.status + ' ' + txt.slice(0, 160));
    return txt ? JSON.parse(txt) : null;
  } finally { clearTimeout(to); }
}
/** état d'un utilisateur : objet, ou null s'il n'existe pas encore */
async function load(userId) {
  const rows = await call(TABLE + '?user_id=eq.' + encodeURIComponent(userId) + '&select=data', { method: 'GET', headers: headers() });
  return rows && rows[0] && rows[0].data ? rows[0].data : null;
}
async function save(userId, data) {
  await call(TABLE + '?on_conflict=user_id', { method: 'POST', headers: headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }), body: JSON.stringify({ user_id: userId, data, updated_at: new Date().toISOString() }) });
  return true;
}
async function listUsers() {
  const rows = await call(TABLE + '?select=user_id', { method: 'GET', headers: headers() });
  return (rows || []).map(r => r.user_id).filter(x => /^[A-Za-z0-9_-]+$/.test(String(x)));
}
module.exports = { enabled, load, save, listUsers };
