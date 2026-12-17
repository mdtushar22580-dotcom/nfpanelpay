const DB_URL = 'https://nf-panel-sell-default-rtdb.asia-southeast1.firebasedatabase.app';
// Firebase web key ab code e nei: Secret FIREBASE_WEB_KEY theke ashe
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};
const enc = new TextEncoder();

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}
function fail(msg, status = 400) { return json({ ok: false, error: msg }, status); }
function b64(buf) {
  const u8 = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function b64s(str) { return b64(enc.encode(str)); }
function rid(p) { return p + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
function nowStr() { return new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }); }
function stockSlug(s) { return String(s || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'plan'; }
function safeReturn(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol === 'https:' || x.hostname === 'localhost') return x.origin + x.pathname;
  } catch (e) {}
  return '';
}

/* ---------- Firebase ---------- */
let tok = { t: '', exp: 0 };
async function fbToken(env) {
  if (tok.t && Date.now() < tok.exp) return tok.t;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const head = b64s(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64s(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + claim)));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + claim + '.' + sig
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('firebase token fail');
  tok = { t: j.access_token, exp: Date.now() + 50 * 60 * 1000 };
  return tok.t;
}
async function dbGet(env, path) {
  const t = await fbToken(env);
  const r = await fetch(`${DB_URL}/${path}.json?access_token=${t}`, { headers: { 'X-Firebase-ETag': 'true' } });
  return { value: await r.json(), etag: r.headers.get('ETag') };
}
async function dbPut(env, path, data, etag) {
  const t = await fbToken(env);
  const h = { 'Content-Type': 'application/json' };
  if (etag) h['if-match'] = etag;
  const r = await fetch(`${DB_URL}/${path}.json?access_token=${t}`, { method: 'PUT', headers: h, body: JSON.stringify(data) });
  return r.status;
}
async function dbPush(env, path, data) {
  const t = await fbToken(env);
  await fetch(`${DB_URL}/${path}.json?access_token=${t}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
}
// atomic: fn returns new value; undefined = cancel
async function fbTxn(env, path, fn) {
  for (let i = 0; i < 4; i++) {
    const { value, etag } = await dbGet(env, path);
    const next = fn(value);
    if (next === undefined) return { ok: false, value };
    if ((await dbPut(env, path, next, etag)) === 200) return { ok: true, value: next };
  }
  return { ok: false, value: null };
}
async function verifyUser(env, idToken) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + env.FIREBASE_WEB_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  const j = await r.json();
  const u = j.users && j.users[0];
  if (!u) return null;
  return { uid: u.localId, email: u.email || '', name: u.displayName || (u.email || '').split('@')[0] || 'User' };
}
async function isBlocked(env, uid) {
  if ((await dbGet(env, 'appData/nfpb_maint_v1')).value?.enabled === true) return 'Website maintenance চলছে';
  if ((await dbGet(env, 'bans/' + uid)).value) return 'Account বন্ধ আছে';
  return '';
}

/* ---------- Stock ---------- */
// plan naam: space, underscore, dash, letter case sob ignore kore match hobe (1 Hours = 1_HOURS = 1-hours)
function normPlan(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
async function popStock(env, pid, plan) {
  const want = normPlan(plan);
  const node = (await dbGet(env, 'stock/' + pid)).value || {};
  const exact = stockSlug(plan);
  const matches = Object.keys(node).filter((k) => normPlan(k) === want);
  const order = [exact, ...matches.filter((s) => s !== exact)];
  for (const sl of order) {
    const k = await popSlug(env, pid, sl);
    if (k) return k;
  }
  return null;
}
async function popSlug(env, pid, slug) {
  let key = null;
  const r = await fbTxn(env, 'stock/' + pid + '/' + slug, (v) => {
    key = null;
    if (!v || typeof v !== 'object') return undefined;
    const ks = Object.keys(v); if (!ks.length) return undefined;
    key = String(v[ks[0]]);
    const n = { ...v }; delete n[ks[0]];
    return Object.keys(n).length ? n : null;
  });
  return r.ok ? key : null;
}
/* ---------- Supplier: NF Reseller Portal (sob setting ekhanei, admin e kichu nei) ---------- */
// Lagbe shudhu Worker Secret: NF_API_KEY
const NF_ON = true; // false korle auto kena bondho, shudhu nijer stock theke jabe
const NF_URL = 'https://resellerportal.nfpanel.shop/v1.php';

async function nfCall(env, params) {
  const r = await fetch(NF_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Token': env.NF_API_KEY || '' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(45000)
  });
  const raw = await r.text();
  try { return JSON.parse(raw); }
  catch (e) { return { success: false, message: 'HTTP ' + r.status + ' non-JSON: ' + raw.replace(/\s+/g, ' ').slice(0, 90) }; }
}

// retry nai: retry korle abar taka katbe
async function nfGenerate(env, nfId) {
  if (!env.NF_API_KEY) return { key: null, why: 'NF_API_KEY secret nai' };
  try {
    const j = await nfCall(env, { action: 'generate_key', plan_id: Number(nfId), quantity: 1 });
    if (j && j.success && j.keys && j.keys[0]) return { key: String(j.keys[0]), why: '' };
    const why = String((j && j.message) || 'no message').slice(0, 100);
    console.log('NF fail (plan ' + nfId + '): ' + why);
    return { key: null, why };
  } catch (e) {
    const why = (e && e.name === 'TimeoutError') ? 'NF 45s e reply dey nai (timeout)' : String((e && e.message) || e).slice(0, 100);
    console.log('NF error (plan ' + nfId + '): ' + why);
    return { key: null, why };
  }
}

// 1) nijer stock, 2) NF (plan e NF ID thakle)
async function deliverKey(env, pid, plan, nfId) {
  if (nfId) {
    const byId = await popSlug(env, pid, 'id_' + nfId);
    if (byId) return { key: byId, why: '' };
  }
  const byName = await popStock(env, pid, plan);
  if (byName) return { key: byName, why: '' };
  if (!nfId) return { key: null, why: 'ei plan e NF ID dewa nai' };
  if (!NF_ON) return { key: null, why: 'NF_ON false' };
  return nfGenerate(env, nfId);
}

/* ---------- Dam ar NF ID server nijei ber kore (browser er kotha bishshash kore na) ---------- */
const LEVELS = [[0, 0], [200, 3], [500, 5], [2000, 8], [5000, 10], [10000, 12]]; // index.html er LEVELS er soman

async function findPlan(env, uid, pid, planName) {
  let list = (await dbGet(env, 'appData/nfpb_products_v2')).value;
  try { if (typeof list === 'string') list = JSON.parse(list); } catch (e) { list = null; }
  const p = Array.isArray(list) && list.find((x) => x && String(x.id) === pid);
  if (!p || !Array.isArray(p.plans)) return { error: 'Product pawa jay nai, page refresh koro' };
  const pl = p.plans.find((x) => x && x.name === planName);
  if (!pl) return { error: 'Plan pawa jay nai, page refresh koro' };
  if ((p.status && p.status !== 'available') || pl.stock) return { error: 'Ei package ekhon Stock Out' };

  const d = Number(p.discount) || 0;
  const legacy = p.plans.every((z) => z.d === undefined);
  let price = Number(pl.price);
  if (d > 0 && d < 100 && (legacy || pl.d === true)) price = Math.round(price * (100 - d) / 100);
  if (p.reseller) {
    const orders = (await dbGet(env, 'orders/' + uid)).value || {};
    const spent = Object.values(orders).reduce((t, o) => t + (o && o.status === 'COMPLETED' ? Number(o.price) || 0 : 0), 0);
    const off = LEVELS.reduce((a, [min, pct]) => (spent >= min ? pct : a), 0);
    if (off) price = Math.round(price * (100 - off) / 100);
  }

  // NF ID: notun field "nf"; purono data te shudhu NF theke ana / NF supplier e boshano ID cholbe
  let nf = pl.nf;
  if (!nf) {
    const old = (await dbGet(env, 'appData/nfpb_supids_v1/' + pid + '/' + planName)).value;
    if (old) nf = old.nf === false ? '' : old.nfId;
    else if (pid.startsWith('nf_')) nf = pl.kmid;
  }
  return { price, nf: String(nf || '').replace(/\D/g, ''), product: String(p.name || pid) };
}

/* ---------- NF Pay (keys Worker secret e thakbe, browser e na) ---------- */
const NFPAY_BASE = 'https://nfpay.mdazizul22580.workers.dev';

// Same account er Worker ke workers.dev URL diye call korle error 1042 ashe.
// Tai Service Binding (env.NFPAY_SVC) thakle seta use hoy, na thakle normal fetch.
function nfFetch(env, path, init) {
  if (env.NFPAY_SVC) return env.NFPAY_SVC.fetch(NFPAY_BASE + path, init);
  return fetch(NFPAY_BASE + path, init);
}

function nfHeaders(env) {
  return {
    'Content-Type': 'application/json',
    'X-Client-ID': env.NFPAY_CLIENT_ID || '',
    'X-Secret-Key': env.NFPAY_SECRET_KEY || '',
    'X-Brand-Key': env.NFPAY_BRAND_KEY || ''
  };
}

// create payment -> payment_url e customer ke pathao
async function upCreate(env, o) {
  const r = await nfFetch(env, '/api/payment/create', {
    method: 'POST',
    headers: nfHeaders(env),
    body: JSON.stringify({
      amount: Number(o.amount),
      order_id: o.metadata.ref,
      customer_name: o.name || 'Customer',
      customer_email: o.email,
      redirect_url: o.redirect_url,
      webhook_url: o.webhook_url
    })
  });
  const txt = await r.text().catch(() => '');
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  if (!j) throw new Error('NFPay HTTP ' + r.status + ': ' + (txt.replace(/\s+/g, ' ').slice(0, 110) || 'empty response'));
  if (!j.ok || !j.payment_url) throw new Error('NFPay HTTP ' + r.status + ': ' + String(j.error || j.message || JSON.stringify(j)).slice(0, 110));
  return { url: j.payment_url, invoice: j.invoice_id || '' };
}

// verify -> status "completed" hole-i paid
async function upVerify(env, invoice) {
  const r = await nfFetch(env, '/api/payment/verify', {
    method: 'POST',
    headers: nfHeaders(env),
    body: JSON.stringify({ invoice_id: invoice })
  });
  return r.json().catch(() => null);
}

function b64url(buf) {
  const u8 = new Uint8Array(buf); let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// X-NF-Signature = base64url(HMAC-SHA256(raw body, Secret Key))
async function verifyNfSig(env, rawBody, sig) {
  if (!sig || !env.NFPAY_SECRET_KEY) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(env.NFPAY_SECRET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = b64url(await crypto.subtle.sign('HMAC', key, enc.encode(rawBody)));
  return mac === sig;
}

/* ---------- Payment completion (idempotent) ---------- */
async function completePayment(env, invoice) {
  const v = await upVerify(env, invoice);
  if (!v || String(v.status).toLowerCase() !== 'completed') return { done: false, status: v && v.status };
  const ref = v.order_id || (v.metadata && v.metadata.ref);
  if (!ref) return { done: false, status: 'NO_REF' };
  const ap = (await dbGet(env, 'autoPay/' + ref)).value;
  if (!ap) return { done: false, status: 'UNKNOWN_REF' };
  if (ap.state === 'done' || ap.state === 'done_refund') return { done: true, already: true, kind: ap.kind };

  const paid = Number(v.amount) || 0, due = Number(ap.amount) || 0;
  if (paid + 0.01 < due) {
    await dbPut(env, 'autoPay/' + ref + '/state', 'amount_mismatch');
    return { done: false, status: 'AMOUNT_MISMATCH' };
  }
  const lock = await fbTxn(env, 'autoPay/' + ref + '/state', (s) =>
    (s === 'created' || s === 'error' || s === 'failed') ? 'processing' : undefined);
  if (!lock.ok) return { done: true, already: true, kind: ap.kind };

  if (ap.kind === 'deposit') {
    await fbTxn(env, 'balances/' + ap.uid, (b) => (Number(b) || 0) + due);
    await dbPut(env, 'deposits/' + ap.uid + '/' + ap.depId + '/status', 'COMPLETED');
    await dbPut(env, 'autoPay/' + ref + '/state', 'done');
    await dbPush(env, 'balanceLogs', {
      uid: ap.uid, name: ap.name || '', email: ap.email || '', type: 'deposit',
      amount: due, note: 'Deposit ' + ap.depId + ' · UddoktaPay', date: nowStr(), at: Date.now()
    });
    return { done: true, kind: 'deposit' };
  }

  const dk = await deliverKey(env, ap.product, ap.planName, ap.nf);
  const key = dk && dk.key;
  if (key) {
    const oid2 = rid('O');
    await dbPut(env, 'orders/' + ap.uid + '/' + oid2, {
      id: oid2, uid: ap.uid, productId: ap.product || '', product: ap.product || '', plan: ap.planName || '', price: due,
      key, status: 'COMPLETED', method: 'UddoktaPay', createdAt: Date.now(), date: nowStr()
    });
    if (ap.promo) await dbPut(env, 'users/' + ap.uid + '/promoUsed/' + ap.promo, true);
    await dbPut(env, 'autoPay/' + ref + '/state', 'done');
    return { done: true, kind: 'order', delivered: true };
  }
  // key na pele taka balance e ferot
  await fbTxn(env, 'balances/' + ap.uid, (b) => (Number(b) || 0) + due);
  await dbPut(env, 'orders/' + ap.uid + '/' + rid('O'), {
    uid: ap.uid, name: ap.planName || '', price: due, status: 'REFUNDED',
    reason: 'Stock out' + (dk && dk.why ? ' [' + dk.why + ']' : ''), method: 'UddoktaPay', createdAt: Date.now(), date: nowStr()
  });
  await dbPut(env, 'autoPay/' + ref + '/state', 'done_refund');
  return { done: true, kind: 'order', delivered: false, refunded: true };
}

/* ---------- Routes ---------- */
// Pay with Balance
/* ---------- Promo (server-side check) ---------- */
async function promoCheck(env, uid, code, pid, base) {
  const c = String(code || '').trim().toUpperCase();
  if (!c || !/^[A-Z0-9_-]{1,40}$/.test(c)) return 0;
  if (!(Number(base) > 10)) return 0;                       // 10 taka plan e coupon kaj korbe na
  const p = (await dbGet(env, 'appData/nfpb_promos_v1/' + c)).value;
  if (!p || Number(p.expiresAt) < Date.now()) return 0;
  if (p.scope && p.scope !== 'ALL' && String(p.scope) !== String(pid)) return 0;
  const used = (await dbGet(env, 'users/' + uid + '/promoUsed/' + c)).value;
  if (used) return 0;
  return Math.min(99, Math.max(0, Number(p.pct) || 0));
}

async function routeStockBuy(req, env) {
  const b = await req.json().catch(() => ({}));
  const user = await verifyUser(env, b.idToken);
  if (!user) return fail('Login করো', 401);
  const blocked = await isBlocked(env, user.uid);
  if (blocked) return fail(blocked, 403);
  const pid = String(b.productId || ''), plan = String(b.planName || '');
  if (!/^[A-Za-z0-9_-]+$/.test(pid) || !plan) return fail('Product/plan নেই');
  const info = await findPlan(env, user.uid, pid, plan);
  if (info.error) return fail(info.error, 409);
  if (Number(b.price) !== info.price) return fail('দাম বদলেছে, page refresh করো', 409);
  let price = info.price;
  const _pct1 = await promoCheck(env, user.uid, b.promo, pid, price);
  const _promo1 = _pct1 ? String(b.promo).trim().toUpperCase() : '';
  if (_pct1) price = Math.max(1, Math.round(price * (100 - _pct1) / 100));
  if (!(price > 0)) return fail('Price নেই');

  // age taka kate, tarpor key: ek balance diye duibar NF key kena jabe na
  const debit = await fbTxn(env, 'balances/' + user.uid, (c) => {
    const x = Number(c) || 0; return x < price ? undefined : x - price;
  });
  if (!debit.ok) return fail('Balance যথেষ্ট নেই', 402);
  let key = null, why = '';
  try { const d = await deliverKey(env, pid, plan, info.nf); key = d.key; why = d.why; } catch (e) { why = String((e && e.message) || e).slice(0, 100); console.log('deliver error: ' + why); }
  if (!key) {
    await fbTxn(env, 'balances/' + user.uid, (c) => (Number(c) || 0) + price);
    return fail('Stock out' + (why ? ' [' + why + ']' : ''), 409);
  }
  const oid = rid('O');
  await dbPut(env, 'orders/' + user.uid + '/' + oid, {
    id: oid, uid: user.uid, productId: pid, product: info.product, plan: plan, price,
    key, status: 'COMPLETED', method: 'Balance', createdAt: Date.now(), date: nowStr()
  });
  if (_promo1) await dbPut(env, 'users/' + user.uid + '/promoUsed/' + _promo1, true);
  return json({ ok: true, orderId: oid, key });
}

// Add Money (Auto)
async function routeDepositCreate(req, env) {
  const b = await req.json().catch(() => ({}));
  const user = await verifyUser(env, b.idToken);
  if (!user) return fail('Login করো', 401);
  const blocked = await isBlocked(env, user.uid);
  if (blocked) return fail(blocked, 403);
  const amount = Math.floor(Number(b.amount));
  if (!Number.isFinite(amount) || amount < 10 || amount > 50000) return fail('Amount ৳10 থেকে ৳50000 এর মধ্যে দাও');
  const ret = safeReturn(b.returnUrl);
  if (!ret) return fail('Return URL ঠিক নেই');
  const ref = rid('AP'), depId = rid('DEP'), origin = new URL(req.url).origin;
  await dbPut(env, 'autoPay/' + ref, {
    ref, kind: 'deposit', uid: user.uid, name: user.name, email: user.email, amount, depId,
    returnUrl: ret, state: 'created', createdAt: Date.now()
  });
  await dbPut(env, 'deposits/' + user.uid + '/' + depId, {
    id: depId, uid: user.uid, method: 'UddoktaPay', amount, trx: '', status: 'PENDING', createdAt: Date.now(), date: nowStr()
  });
  let up;
  try {
    up = await upCreate(env, {
      name: user.name, email: user.email || user.uid + '@nfpanel.app', amount, metadata: { ref },
      redirect_url: origin + '/return/' + ref, cancel_url: ret + '?pay=cancel', webhook_url: origin + '/webhook'
    });
  } catch (e) {
    await dbPut(env, 'deposits/' + user.uid + '/' + depId + '/status', 'DECLINED');
    await dbPut(env, 'autoPay/' + ref + '/state', 'failed');
    throw e;
  }
  await dbPut(env, 'autoPay/' + ref + '/invoice', up.invoice);
  return json({ ok: true, url: up.url });
}

// Auto Pay plan kena
async function routeOrderCreate(req, env) {
  const b = await req.json().catch(() => ({}));
  const user = await verifyUser(env, b.idToken);
  if (!user) return fail('Login করো', 401);
  const blocked = await isBlocked(env, user.uid);
  if (blocked) return fail(blocked, 403);
  const _pid2 = String(b.productId || ''), plan = String(b.planName || '');
  if (!/^[A-Za-z0-9_-]+$/.test(_pid2) || !plan) return fail('Product/plan নেই');
  const info = await findPlan(env, user.uid, _pid2, plan);
  if (info.error) return fail(info.error, 409);
  if (Number(b.clientPrice) !== info.price) return fail('দাম বদলেছে, page refresh করো', 409);
  let price = info.price;
  const _pct2 = await promoCheck(env, user.uid, b.promo, _pid2, price);
  const _promo2 = _pct2 ? String(b.promo).trim().toUpperCase() : '';
  if (_pct2) price = Math.max(1, Math.round(price * (100 - _pct2) / 100));
  if (!price || price <= 0) return fail('Price নেই');
  const ret = safeReturn(b.returnUrl);
  if (!ret) return fail('Return URL ঠিক নেই');
  const buyer = String(b.buyer || user.name).trim();
  const ref = rid('AP'), origin = new URL(req.url).origin;
  await dbPut(env, 'autoPay/' + ref, {
    ref, kind: 'order', uid: user.uid, name: buyer, email: user.email, amount: price, promo: _promo2,
    product: _pid2, planName: plan, nf: info.nf, phone: String(b.phone || ''),
    returnUrl: ret, state: 'created', createdAt: Date.now()
  });
  const up = await upCreate(env, {
    name: buyer, email: user.email || user.uid + '@nfpanel.app', amount: price, metadata: { ref },
    redirect_url: origin + '/return/' + ref, cancel_url: ret + '?pay=cancel', webhook_url: origin + '/webhook'
  });
  await dbPut(env, 'autoPay/' + ref + '/invoice', up.invoice);
  return json({ ok: true, url: up.url });
}

// NF Pay webhook: signature check ar tarpor payment verify
async function routeWebhook(req, env) {
  const raw = await req.text();
  const sig = req.headers.get('X-NF-Signature') || req.headers.get('x-nf-signature');
  if (!(await verifyNfSig(env, raw, sig))) return new Response('forbidden', { status: 403 });
  let b = {}; try { b = JSON.parse(raw); } catch (e) {}
  if (!b.invoice_id) return new Response('no invoice', { status: 400 });
  try {
    await completePayment(env, b.invoice_id);
    return new Response('ok');
  } catch (e) {
    return new Response('retry', { status: 500 });
  }
}

// Payment er por user ke site e phere pathay
async function routeReturn(req, env, ref) {
  const u = new URL(req.url);
  const ap = (await dbGet(env, 'autoPay/' + ref)).value;
  const back = (ap && ap.returnUrl) || '';
  if (!back) return new Response('Payment received. Site e phire jao.', { status: 200 });
  let q = '?pay=pending';
  const invoice = u.searchParams.get('invoice_id') || (ap && ap.invoice) || '';
  if (invoice) {
    try {
      const r = await completePayment(env, invoice);
      if (r.done) q = '?pay=success&k=' + (r.kind || '');
      else if (r.status && r.status !== 'PENDING') q = '?pay=failed';
    } catch (e) { q = '?pay=pending'; }
  }
  return Response.redirect(back + q, 302);
}

/* ---------- Router ---------- */
/* ---------- Key reset (bondho) ---------- */
async function routeKeyReset(req, env) {
  return fail('Key reset ekhon bondho ache', 400);
}

/* ---------- Admin: NF Reseller Portal products (import er jonno) ---------- */
async function routeAdminNfProducts(req, env) {
  const b = await req.json().catch(() => ({}));
  const user = await verifyUser(env, b.idToken);
  if (!user || String(user.email || '').toLowerCase() !== 'mdtushar22580@gmail.com') return fail('Admin only', 403);
  try {
    const j = await nfCall(env, { action: 'products' });
    if (!j || !j.success) return fail((j && j.message) || 'NF products load hoy nai', 502);
    return json({ ok: true, products: j.products || [] });
  } catch (e) {
    return fail('NF connection error', 502);
  }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const u = new URL(req.url);
    try {
      if (req.method === 'POST' && u.pathname === '/stock/buy') return await routeStockBuy(req, env);
      if (req.method === 'POST' && u.pathname === '/deposit/create') return await routeDepositCreate(req, env);
      if (req.method === 'POST' && u.pathname === '/order/create') return await routeOrderCreate(req, env);
      if (req.method === 'POST' && u.pathname === '/key/reset') return await routeKeyReset(req, env);
      if (req.method === 'POST' && u.pathname === '/admin/nf/products') return await routeAdminNfProducts(req, env);
      if (req.method === 'POST' && u.pathname === '/webhook') return await routeWebhook(req, env);
      const m = u.pathname.match(/^\/return\/([A-Za-z0-9]+)$/);
      if (m) return await routeReturn(req, env, m[1]);
      if (u.pathname === '/') return new Response('NF Panel pay worker OK', { headers: CORS });
      return fail('Not found', 404);
    } catch (e) {
      return fail('Server error: ' + String(e.message || e).slice(0, 160), 500);
    }
  }
};
