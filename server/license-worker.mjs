/**
 * Si Translate Pro — Zero-cost Cloudflare Worker Offline License Signer
 *
 * Supports both overseas (Lemon Squeezy License API) and domestic (Mianbaoduo / custom order keys in KV).
 * Signs an Ed25519 offline token `SI1.<base64url(payload)>.<base64url(sig)>` verified locally in the extension.
 *
 * Production hardening note:
 *   - For high-concurrency seat enforcement, back device binding with a Cloudflare Durable Object or D1 transaction
 *     instead of eventually-consistent KV read-modify-write, and enable Cloudflare Rate Limiting / Turnstile.
 *
 * Environment bindings required in Wrangler:
 *   - ED25519_PRIVATE_KEY_PKCS8_B64  (secret: base64 or PEM PKCS8 Ed25519 private key)
 *   - LICENSES_KV                     (Cloudflare KV namespace for order activation & device seat tracking)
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

// Coalesce simultaneous retries on this isolate. KV handles subsequent requests.
const activations = new WeakMap();
async function activateLemon(code, deviceId, env, nowSec) {
  const kv = env.LICENSES_KV, store = String(env.LEMONSQUEEZY_STORE_ID ?? '');
  if (!kv) return verifyLemonSqueezy(code, deviceId, store);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  const key = 'ls_bind:' + hash + ':' + deviceId;
  let pending = activations.get(kv);
  if (!pending) activations.set(kv, pending = new Map());
  const binding = store + ':' + key;
  if (pending.has(binding)) return pending.get(binding);
  const activation = (async () => {
    const cached = await kv.get(key, 'json');
    if (cached?.ok === true && cached.store === store && cached.id && validLicense(cached, nowSec)) return cached;
    const meta = await verifyLemonSqueezy(code, deviceId, store);
    if (meta.ok && validLicense(meta, nowSec)) await kv.put(key, JSON.stringify({ ...meta, store }));
    return meta;
  })();
  pending.set(binding, activation);
  try { return await activation; }
  finally { pending.delete(binding); }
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
      const nowSec = Math.floor(Date.now() / 1000);
      let meta;
      if (provider === 'lemonsqueezy') {
        meta = await activateLemon(cleanCode, deviceId, env, nowSec);
      } else {
        // Domestic order key stored in KV: key = `order:<code>`, value = JSON { id, plan, exp?, seats, devices: [], email? }
        const raw = await env.LICENSES_KV.get(`order:${cleanCode}`, 'json');
        if (!validLicense(raw, nowSec)) {
          return new Response(JSON.stringify({ ok: false, error: '激活码无效、已过期或已达设备上限。' }), { status: 403, headers });
        }
        const { plan, exp } = raw;
        const devices = Array.isArray(raw.devices) ? raw.devices.filter(d => typeof d === 'string') : [];
        const seats = Math.max(1, Math.min(100, Number(raw.seats) || 3));
        if (!devices.includes(deviceId)) {
          if (devices.length >= seats) {
            return new Response(JSON.stringify({ ok: false, error: '激活码无效、已过期或已达设备上限。' }), { status: 403, headers });
          }
          devices.push(deviceId);
          await env.LICENSES_KV.put(`order:${cleanCode}`, JSON.stringify({ ...raw, devices }));
        }
        meta = {
          ok: true,
          id: cleanId(raw.id, `ord-${cleanCode.slice(0, 12)}`),
          plan,
          exp: exp ?? undefined,
          seats,
          email: typeof raw.email === 'string' ? raw.email.trim().slice(0, 160) : undefined
        };
      }

      if (!meta.ok || !validLicense(meta, Math.floor(Date.now() / 1000))) {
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
