/**
 * Si Translate Pro — Zero-cost Cloudflare Worker Offline License Signer
 *
 * Supports both overseas (Lemon Squeezy License API) and domestic (Mianbaoduo / custom order keys in KV).
 * Signs an Ed25519 offline token `SI1.<base64url(payload)>.<base64url(sig)>` verified locally in the extension.
 *
 * Environment bindings required in Wrangler:
 *   - ED25519_PRIVATE_KEY_PKCS8_B64  (secret: base64 PKCS8 Ed25519 private key)
 *   - LICENSES_KV                     (Cloudflare KV namespace for order activation & device seat tracking)
 *   - LEMONSQUEEZY_STORE_ID           (optional: store ID for Lemon Squeezy validation)
 */

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64(b64) {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function signPayload(payload, pkcs8B64) {
  const key = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8B64), 'Ed25519', false, ['sign']);
  const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(`SI1.${body}`)));
  return `SI1.${body}.${toBase64Url(sig)}`;
}

async function verifyLemonSqueezy(licenseKey, instanceName, expectedStoreId) {
  const res = await fetch('https://api.lemonsqueezy.com/v1/licenses/activate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ license_key: licenseKey, instance_name: instanceName })
  });
  const data = await res.json();
  if (!res.ok || !data.activated) return { ok: false, error: data.error || 'Lemon Squeezy 激活码无效或已达设备上限。' };
  if (expectedStoreId && String(data.meta?.store_id) !== String(expectedStoreId)) {
    return { ok: false, error: '激活码不属于当前产品。' };
  }
  const expiresAt = data.license_key?.expires_at ? Math.floor(Date.parse(data.license_key.expires_at) / 1000) : undefined;
  return {
    ok: true,
    id: `ls-${data.license_key?.id ?? licenseKey.slice(0, 8)}`,
    plan: expiresAt ? 'annual' : 'lifetime',
    exp: expiresAt,
    seats: data.license_key?.activation_limit ?? 3,
    email: data.meta?.customer_email
  };
}

export default {
  async fetch(request, env) {
    const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return new Response(JSON.stringify({ ok: false, error: 'Method Not Allowed' }), { status: 405, headers });

    try {
      const { code, deviceId = 'chrome-ext', provider = 'kv' } = await request.json();
      const cleanCode = String(code ?? '').trim();
      if (!cleanCode || cleanCode.length > 128) {
        return new Response(JSON.stringify({ ok: false, error: '请输入有效的订单激活码。' }), { status: 400, headers });
      }

      let meta;
      if (provider === 'lemonsqueezy') {
        meta = await verifyLemonSqueezy(cleanCode, String(deviceId).slice(0, 64), env.LEMONSQUEEZY_STORE_ID);
      } else {
        // Domestic order key stored in KV: key = `order:<code>`, value = JSON { plan, exp?, seats, devices: [], email? }
        const raw = await env.LICENSES_KV.get(`order:${cleanCode}`, 'json');
        if (!raw) return new Response(JSON.stringify({ ok: false, error: '未找到该激活码，请检查输入。' }), { status: 404, headers });
        const devices = Array.isArray(raw.devices) ? raw.devices : [];
        const seats = Number(raw.seats) || 3;
        if (!devices.includes(deviceId)) {
          if (devices.length >= seats) {
            return new Response(JSON.stringify({ ok: false, error: `该激活码已达到 ${seats} 台设备绑定上限。` }), { status: 403, headers });
          }
          devices.push(deviceId);
          await env.LICENSES_KV.put(`order:${cleanCode}`, JSON.stringify({ ...raw, devices }));
        }
        meta = { ok: true, id: raw.id || `ord-${cleanCode.slice(0, 8)}`, plan: raw.plan === 'annual' ? 'annual' : 'lifetime', exp: raw.exp, seats, email: raw.email };
      }

      if (!meta.ok) return new Response(JSON.stringify({ ok: false, error: meta.error }), { status: 403, headers });

      const payload = {
        v: 1,
        id: meta.id,
        plan: meta.plan,
        iat: Math.floor(Date.now() / 1000),
        ...(meta.exp ? { exp: meta.exp } : {}),
        ...(meta.seats ? { seats: meta.seats } : {}),
        ...(meta.email ? { email: meta.email } : {})
      };
      const token = await signPayload(payload, env.ED25519_PRIVATE_KEY_PKCS8_B64);
      return new Response(JSON.stringify({ ok: true, token }), { status: 200, headers });
    } catch {
      return new Response(JSON.stringify({ ok: false, error: '激活服务暂时不可用，请稍后重试。' }), { status: 500, headers });
    }
  }
};
