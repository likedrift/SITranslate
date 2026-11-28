export type LicensePlan = 'lifetime' | 'annual';
export type ProFeature = 'transcript_export' | 'ai_summary' | 'vocab_export' | 'glossary_profiles';

export interface LicensePayload {
  v: 1;
  id: string;
  plan: LicensePlan;
  email?: string;
  iat: number;
  exp?: number;
  seats?: number;
}

export interface LicenseStatus {
  active: boolean;
  state: 'free' | 'active' | 'expired' | 'invalid';
  plan?: LicensePlan;
  id?: string;
  email?: string;
  iat?: number;
  exp?: number;
  seats?: number;
  message: string;
}

export interface StoredLicense {
  token: string;
  activatedAt: number;
}

/** Upper bound for Unix timestamp seconds (safe for JavaScript Date.toISOString). */
export const MAX_LICENSE_EXP_SEC = 8_640_000_000_000;

/**
 * Valid 32-byte raw Ed25519 public key (base64url) for Si Translate Pro offline verification.
 * Replace with your offline-generated production public key before commercial store launch.
 */
export const OFFICIAL_PUBLIC_KEY_B64URL = 'AnkIZBIfZ2ORuGeu-9EYRet0u3Da2jgDcnMxMpuXnzY';

export function toBase64Url(bytes: Uint8Array): string {
  const CHUNK = 8192;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) throw new Error('无效的编码格式。');
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function isLicensePayload(value: unknown): value is LicensePayload {
  if (!value || typeof value !== 'object') return false;
  const p = value as LicensePayload;
  const validPlan = p.plan === 'lifetime' || p.plan === 'annual';
  const validExp = p.exp === undefined || (Number.isSafeInteger(p.exp) && p.exp > 0 && p.exp <= MAX_LICENSE_EXP_SEC);
  const validSeats = p.seats === undefined || (Number.isSafeInteger(p.seats) && p.seats >= 1 && p.seats <= 100);
  const validEmail = p.email === undefined || (typeof p.email === 'string' && p.email.length <= 160);
  return (
    p.v === 1 &&
    typeof p.id === 'string' &&
    p.id.length >= 3 &&
    p.id.length <= 80 &&
    validPlan &&
    Number.isSafeInteger(p.iat) &&
    p.iat > 0 &&
    p.iat <= MAX_LICENSE_EXP_SEC &&
    validExp &&
    (p.plan === 'lifetime' || typeof p.exp === 'number') &&
    validSeats &&
    validEmail
  );
}

/** Signs a Pro license payload with an Ed25519 private CryptoKey (used by worker & tests). */
export async function signLicenseToken(payload: LicensePayload, privateKey: CryptoKey): Promise<string> {
  if (!isLicensePayload(payload)) throw new Error('许可证载荷格式无效。');
  const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const message = new TextEncoder().encode(`SI1.${body}`);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, message));
  return `SI1.${body}.${toBase64Url(sig)}`;
}

/** Re-evaluates expiry on a cached LicenseStatus so long-lived workers enforce annual expiry promptly. */
export function effectiveLicenseStatus(status: LicenseStatus, nowSec = Math.floor(Date.now() / 1000)): LicenseStatus {
  if (status.active && status.exp !== undefined && nowSec > status.exp) {
    const dateText = new Date(Math.min(status.exp, MAX_LICENSE_EXP_SEC) * 1000).toISOString().slice(0, 10);
    return {
      ...status,
      active: false,
      state: 'expired',
      message: `思译 Pro 订阅已于 ${dateText} 到期，已平滑切回免费版。`
    };
  }
  return status;
}

/** Verifies an offline Ed25519 signed `SI1.<payload>.<signature>` license token without any network call. */
export async function verifyLicenseToken(
  rawToken: string | undefined | null,
  options: { nowSec?: number; publicKeyB64?: string } = {}
): Promise<LicenseStatus> {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!token) {
    return { active: false, state: 'free', message: '当前为开源免费版（BYOK 核心功能永久免费）。' };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'SI1' || !parts[1] || !parts[2]) {
    return { active: false, state: 'invalid', message: '激活凭证格式无效，请检查是否完整复制 SI1 开头凭证。' };
  }
  let payloadBytes: Uint8Array;
  let signatureBytes: Uint8Array;
  let parsed: unknown;
  try {
    payloadBytes = fromBase64Url(parts[1]);
    signatureBytes = fromBase64Url(parts[2]);
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { active: false, state: 'invalid', message: '激活凭证解析失败。' };
  }
  if (!isLicensePayload(parsed) || signatureBytes.length !== 64) {
    return { active: false, state: 'invalid', message: '激活凭证结构或签名长度无效。' };
  }
  try {
    const pubRaw = fromBase64Url(options.publicKeyB64 ?? OFFICIAL_PUBLIC_KEY_B64URL);
    if (pubRaw.length !== 32) {
      return { active: false, state: 'invalid', message: '内置公钥配置无效。' };
    }
    const publicKey = await crypto.subtle.importKey('raw', pubRaw as BufferSource, 'Ed25519', false, ['verify']);
    const signedData = new TextEncoder().encode(`SI1.${parts[1]}`);
    const ok = await crypto.subtle.verify('Ed25519', publicKey, signatureBytes as BufferSource, signedData);
    if (!ok) {
      return { active: false, state: 'invalid', message: '激活凭证签名校验未通过。' };
    }
  } catch {
    return { active: false, state: 'invalid', message: '无法验证激活凭证签名。' };
  }
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (parsed.exp !== undefined && nowSec > parsed.exp) {
    const dateText = new Date(parsed.exp * 1000).toISOString().slice(0, 10);
    return {
      active: false,
      state: 'expired',
      plan: parsed.plan,
      id: parsed.id,
      email: parsed.email,
      iat: parsed.iat,
      exp: parsed.exp,
      seats: parsed.seats,
      message: `思译 Pro 订阅已于 ${dateText} 到期，已平滑切回免费版。`
    };
  }
  const planText = parsed.plan === 'lifetime' ? '买断永久版' : `年付版（有效期至 ${new Date(parsed.exp! * 1000).toISOString().slice(0, 10)}）`;
  return {
    active: true,
    state: 'active',
    plan: parsed.plan,
    id: parsed.id,
    email: parsed.email,
    iat: parsed.iat,
    exp: parsed.exp,
    seats: parsed.seats,
    message: `思译 Pro 已激活 · ${planText}`
  };
}

export function hasProFeature(status: LicenseStatus | undefined, _feature: ProFeature): boolean {
  return status ? effectiveLicenseStatus(status).active : false;
}

export const FREE_LICENSE_STATUS: LicenseStatus = {
  active: false,
  state: 'free',
  message: '当前为开源免费版（BYOK 核心功能永久免费）。'
};
