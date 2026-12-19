/**
 * Si Translate Pro — Zero-cost Cloudflare Worker Offline License Signer
 *
 * Supports both overseas (Lemon Squeezy License API) and domestic (Mianbaoduo / custom order keys in KV).
 * Signs an Ed25519 offline token `SI1.<base64url(payload)>.<base64url(sig)>` verified locally in the extension.
 *
 * Environment bindings required in Wrangler:
 *   - ED25519_PRIVATE_KEY_PKCS8_B64  (secret: base64 or PEM PKCS8 Ed25519 private key)
 *   - LICENSES_KV                     (required for orders, optional mirror for Lemon Squeezy)
 *   - LICENSES_DO                     (bind LicenseSeatCoordinator for cross-edge seat enforcement)
 *   - ALLOWED_ORIGIN                  (optional: e.g. chrome-extension://<your-id>, defaults to *)
 *   - LEMONSQUEEZY_STORE_ID           (optional: store ID for Lemon Squeezy validation)
 */

const MAX_EXP_SEC = 8_640_000_000_000;

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64(input) {
  const clean = String(input ?? '')
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function cleanId(raw, fallback) {
  const s = String(raw ?? '').trim().slice(0, 80);
  return s.length >= 3 ? s : fallback;
}

let signingKey;
function getSigningKey(secret) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('Missing signing key');
  if (signingKey?.secret !== secret) {
    const key = crypto.subtle.importKey('pkcs8', fromBase64(secret), 'Ed25519', false, ['sign']);
    signingKey = { secret, key };
  }
  return signingKey.key;
}

function validLicense(raw, nowSec) {
  if (raw?.plan !== 'annual' && raw?.plan !== 'lifetime') return false;
  const exp = raw.exp;
  if (exp === undefined || exp === null) return raw.plan === 'lifetime';
  return Number.isSafeInteger(exp) && exp > nowSec && exp <= MAX_EXP_SEC;
}

async function signPayload(payload, key) {
  const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(`SI1.${body}`)));
  return `SI1.${body}.${toBase64Url(sig)}`;
}

async function verifyLemonSqueezy(licenseKey, instanceName, expectedStoreId) {
  let res, data;
  try {
    res = await fetch('https://api.lemonsqueezy.com/v1/licenses/activate', {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ license_key: licenseKey, instance_name: instanceName })
    });
    data = await res.json();
  } catch {
    return { ok: false, status: 502, error: '激活服务暂时不可用，请稍后重试。' };
  }
  if (!res.ok || data?.activated !== true || !data.license_key?.id) return { ok: false, error: '激活码无效、已过期或已达设备上限。' };
  if (expectedStoreId && String(data.meta?.store_id) !== String(expectedStoreId)) {
    return { ok: false, error: '激活码不属于当前产品。' };
  }
  const rawExp = data.license_key?.expires_at;
  let exp;
  if (rawExp !== null && rawExp !== undefined && rawExp !== '') {
    const parsedMs = Date.parse(String(rawExp));
    if (!Number.isFinite(parsedMs)) {
      return { ok: false, error: '无法解析激活码有效期，请稍后重试。' };
    }
    exp = Math.floor(parsedMs / 1000);
    if (exp <= 0 || exp > MAX_EXP_SEC) return { ok: false, error: '激活码有效期异常。' };
  }
  return {
    ok: true,
    id: cleanId('ls-' + data.license_key.id, 'ls-unknown'),
    plan: exp !== undefined ? 'annual' : 'lifetime',
    exp,
    seats: Math.max(1, Math.min(100, Number(data.license_key?.activation_limit) || 3)),
    email: typeof data.meta?.customer_email === 'string' ? data.meta.customer_email.trim().slice(0, 160) : undefined
  };
}

async function sha256(code) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const denied = { ok: false, status: 403, error: '激活码无效、已过期或已达设备上限。' };

// The DO is authoritative. A failed KV mirror write must never consume another seat on retry.
async function writeKv(kv, key, value, bestEffort) {
  if (!kv) return;
  try { await kv.put(key, JSON.stringify(value)); }
  catch (error) { if (!bestEffort) throw error; }
}

async function bindOrder({ code, deviceId }, kv, storage) {
  const key = 'order:' + code;
  const raw = await kv.get(key, 'json');
  if (!validLicense(raw, nowSeconds())) return denied;

  const previous = await storage?.get('seats');
  const epoch = raw.resetEpoch ?? 0;
  if (!Number.isSafeInteger(epoch) && typeof epoch !== 'string') return denied;
  const orderEpoch = String(epoch);
  const reset = previous && previous.orderEpoch !== orderEpoch;
  // Never reopen seats on a stale read of an older reset counter.
  if (reset && Number(orderEpoch) < Number(previous.orderEpoch)) return denied;
  const initial = previous ? (reset ? [] : previous.devices) : raw.devices;
  const revoked = new Set(Array.isArray(raw.revokedDevices) ? raw.revokedDevices : []);
  const devices = Array.isArray(initial) ? initial.filter(d => typeof d === 'string' && !revoked.has(d)) : [];
  const seats = Math.max(1, Math.min(100, Math.floor(Number(raw.seats) || 3)));
  const bound = devices.includes(deviceId);
  const allowed = !revoked.has(deviceId) && (bound || devices.length < seats);
  const changed = reset || devices.length !== (initial?.length ?? 0) || (allowed && !bound);
  if (allowed && !bound) devices.push(deviceId);
  if (storage && (!previous || changed)) await storage.put('seats', { devices, orderEpoch });
  if (changed) await writeKv(kv, key, { ...raw, devices }, Boolean(storage));
  if (!allowed) return denied;
  return {
    ok: true, id: cleanId(raw.id, 'ord-' + code.slice(0, 12)),
    plan: raw.plan, exp: raw.exp ?? undefined, seats,
    email: typeof raw.email === 'string' ? raw.email.trim().slice(0, 160) : undefined
  };
}

async function activateLemon({ code, deviceId, hash }, env, storage) {
  const kv = env.LICENSES_KV, store = String(env.LEMONSQUEEZY_STORE_ID ?? '');
  const key = 'bind:' + store + ':' + deviceId;
  const mirrorKey = 'ls_bind:' + hash + ':' + deviceId;
  const binding = await storage?.get(key);
  const cached = binding ?? await kv?.get(mirrorKey, 'json');
  if (cached?.ok === true && cached.store === store && cached.id && validLicense(cached, nowSeconds())) {
    if (storage && !binding) await storage.put(key, cached);
    return cached;
  }
  const meta = await verifyLemonSqueezy(code, deviceId, store);
  if (meta.ok && validLicense(meta, nowSeconds())) {
    const value = { ...meta, store };
    if (storage) await storage.put(key, value);
    await writeKv(kv, mirrorKey, value, Boolean(storage));
  }
  return meta;
}

// Orders queue distinct callers. Duplicate Lemon requests share the same result, including failures.
const pendingByNamespace = new WeakMap();
async function runPending(pending, key, work, share) {
  const previous = pending.get(key);
  if (share && previous) return previous;
  const result = previous ? previous.then(work, work) : work();
  pending.set(key, result);
  try { return await result; }
  finally { if (pending.get(key) === result) pending.delete(key); }
}

export class LicenseSeatCoordinator {
  constructor(ctx, env) {
    if (!ctx.storage) throw new Error('Missing Durable Object storage');
    this.storage = ctx.storage;
    this.env = env;
    this.tail = Promise.resolve();
    this.activations = new Map();
  }

  // Only the Worker binding can reach this handler. Keep external I/O inside the per-code queue.
  async fetch(request) {
    const input = await request.json();
    const lemon = input.provider === 'lemonsqueezy';
    const enqueue = () => {
      const result = this.tail.then(() => lemon
        ? activateLemon(input, this.env, this.storage)
        : bindOrder(input, this.env.LICENSES_KV, this.storage));
      this.tail = result.then(() => {}, () => {});
      return result;
    };
    const meta = await (lemon ? runPending(this.activations, input.deviceId, enqueue, true) : enqueue());
    return Response.json(meta, { status: meta.ok ? 200 : meta.status ?? 403 });
  }
}

async function activate(provider, code, deviceId, env) {
  const ns = env.LICENSES_DO, kv = env.LICENSES_KV;
  if (ns != null && (typeof ns.idFromName !== 'function' || typeof ns.get !== 'function')) {
    throw new Error('Invalid license coordinator binding');
  }
  const lemon = provider === 'lemonsqueezy';
  const hash = ns || lemon ? await sha256(code) : undefined;
  const input = { provider, code, deviceId, hash };
  if (ns) {
    const stub = ns.get(ns.idFromName(provider + ':' + hash));
    const response = await stub.fetch(new Request('https://license.internal/activate', {
      method: 'POST', body: JSON.stringify(input)
    }));
    return response.json();
  }
  if (!kv) return activateLemon(input, env);
  let pending = pendingByNamespace.get(kv);
  if (!pending) pendingByNamespace.set(kv, pending = new Map());
  if (!lemon) return runPending(pending, 'order:' + code, () => bindOrder(input, kv), false);
  const key = 'ls:' + (env.LEMONSQUEEZY_STORE_ID ?? '') + ':' + hash + ':' + deviceId;
  return runPending(pending, key, () => activateLemon(input, env), true);
}

export default {
  async fetch(request, env) {
    const corsOrigin = env?.ALLOWED_ORIGIN || '*';
    const headers = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400'
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return new Response(JSON.stringify({ ok: false, error: 'Method Not Allowed' }), { status: 405, headers });

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ ok: false, error: '请求体必须为有效的 JSON。' }), { status: 400, headers });
    }

    try {
      const cleanCode = typeof body?.code === 'string' ? body.code.trim() : '';
      const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
      const provider = body?.provider === 'lemonsqueezy' ? 'lemonsqueezy' : 'kv';
      if (!cleanCode || cleanCode.length > 128) {
        return new Response(JSON.stringify({ ok: false, error: '请输入有效的订单激活码。' }), { status: 400, headers });
      }
      if (!deviceId || deviceId.length < 8 || deviceId.length > 64 || !/^[A-Za-z0-9._-]+$/.test(deviceId)) {
        return new Response(JSON.stringify({ ok: false, error: '缺少有效的设备标识（deviceId）。' }), { status: 400, headers });
      }

      const kv = env?.LICENSES_KV;
      if ((provider === 'kv' || kv != null) && (typeof kv?.get !== 'function' || typeof kv?.put !== 'function')) {
        throw new Error('Missing license storage');
      }
      // Validate the key before consuming a seat.
      const key = await getSigningKey(env?.ED25519_PRIVATE_KEY_PKCS8_B64);
      const meta = await activate(provider, cleanCode, deviceId, env);
      const nowSec = nowSeconds();
      if (!meta.ok || !validLicense(meta, nowSec)) {
        return new Response(JSON.stringify({ ok: false, error: meta.error ?? '激活码已过期或有效期异常。' }), { status: meta.status ?? 403, headers });
      }

      const payload = {
        v: 1,
        id: meta.id,
        plan: meta.plan,
        iat: nowSec,
        ...(meta.exp != null ? { exp: meta.exp } : {}),
        ...(meta.seats ? { seats: meta.seats } : {}),
        ...(meta.email ? { email: meta.email } : {})
      };
      const token = await signPayload(payload, key);
      return new Response(JSON.stringify({ ok: true, token }), { status: 200, headers });
    } catch {
      return new Response(JSON.stringify({ ok: false, error: '激活服务暂时不可用，请稍后重试。' }), { status: 500, headers });
    }
  }
};
