import type { Settings } from './types';
import { validateSettings } from './validation';
import { normalizeSpeech, type SpeechSettings } from './speech';
import { migrateCaption, validateCaption, type CaptionLayout } from './caption-layout';
import { normalizeGlossaries, type GlossaryStore } from './glossary';
import { normalizeVocab, type VocabItem } from './vocab';
import { toBase64Url, fromBase64Url } from './license';

export interface BackupBundle {
  settings: Settings;
  speechSettings: SpeechSettings;
  captionLayout: CaptionLayout;
  glossaries?: GlossaryStore;
  vocab?: VocabItem[];
}

export interface SiBackupFile {
  format: 'si-translate-backup';
  version: 1;
  mode: 'redacted' | 'encrypted';
  exportedAt: string;
  bundle?: BackupBundle;
  kdf?: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  cipher?: { name: 'AES-GCM'; iv: string; data: string };
}

const PBKDF2_ITERATIONS = 210_000;

function redactBundle(bundle: BackupBundle): BackupBundle {
  const copy = structuredClone(bundle);
  copy.settings.profiles = copy.settings.profiles.map(p => ({ ...p, apiKey: '' }));
  copy.speechSettings = { ...copy.speechSettings, apiKey: '' };
  return copy;
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function validateBundle(raw: unknown): BackupBundle {
  if (!raw || typeof raw !== 'object') throw new Error('备份文件内容无效。');
  const b = raw as Partial<BackupBundle>;
  validateSettings(b.settings);
  const speechSettings = normalizeSpeech(b.speechSettings as SpeechSettings);
  if (speechSettings.profileId && !b.settings.profiles.some(p => p.id === speechSettings.profileId)) {
    delete speechSettings.profileId;
  }
  const captionLayout = migrateCaption(b.captionLayout) ?? b.captionLayout;
  if (!captionLayout) throw new Error('备份缺少字幕设置。');
  validateCaption(captionLayout);
  // A malformed optional collection must not silently replace saved data with an empty list.
  if (b.glossaries !== undefined && (!Array.isArray(b.glossaries?.profiles) || !b.glossaries.profiles.length)) {
    throw new Error('备份中的场景包无效。');
  }
  if (b.vocab !== undefined && !Array.isArray(b.vocab)) throw new Error('备份中的生词本无效。');
  const glossaries = b.glossaries ? normalizeGlossaries(b.glossaries, speechSettings.context) : undefined;
  const vocab = b.vocab ? normalizeVocab(b.vocab) : undefined;
  if (glossaries && b.glossaries && (glossaries.profiles.length !== b.glossaries.profiles.length ||
      glossaries.activeId !== b.glossaries.activeId ||
      b.glossaries.profiles.some((p,i) => typeof p?.name !== 'string' || !p.name.trim() || p.id !== glossaries.profiles[i].id))) {
    throw new Error('备份中的场景包无效。');
  }
  if (vocab && vocab.length !== b.vocab?.length) throw new Error('备份中的生词本无效。');
  return {
    settings: structuredClone(b.settings),
    speechSettings,
    captionLayout,
    ...(glossaries ? { glossaries } : {}),
    ...(vocab ? { vocab } : {})
  };
}

/** Exports configuration either redacted (API keys stripped) or encrypted with PBKDF2 + AES-GCM. */
export async function exportBackup(
  bundle: BackupBundle,
  options: { mode: 'redacted' | 'encrypted'; passphrase?: string; now?: Date }
): Promise<string> {
  const clean = validateBundle(bundle);
  const exportedAt = (options.now ?? new Date()).toISOString();
  if (options.mode === 'redacted') {
    const file: SiBackupFile = {
      format: 'si-translate-backup',
      version: 1,
      mode: 'redacted',
      exportedAt,
      bundle: redactBundle(clean)
    };
    return JSON.stringify(file, null, 2);
  }
  const passphrase = options.passphrase?.trim() ?? '';
  if (passphrase.length < 6) throw new Error('加密口令至少需要 6 个字符。');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS);
  const plaintext = new TextEncoder().encode(JSON.stringify(clean));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const file: SiBackupFile = {
    format: 'si-translate-backup',
    version: 1,
    mode: 'encrypted',
    exportedAt,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: PBKDF2_ITERATIONS, salt: toBase64Url(salt) },
    cipher: { name: 'AES-GCM', iv: toBase64Url(iv), data: toBase64Url(ciphertext) }
  };
  return JSON.stringify(file, null, 2);
}

/** Imports and validates a redacted or AES-GCM encrypted Si Translate backup file. */
export async function importBackup(
  rawJson: string,
  passphrase?: string
): Promise<{ mode: 'redacted' | 'encrypted'; bundle: BackupBundle }> {
  if (rawJson.length > 5_000_000) throw new Error('备份文件过大。');
  let parsed: SiBackupFile;
  try {
    parsed = JSON.parse(rawJson) as SiBackupFile;
  } catch {
    throw new Error('备份文件不是有效的 JSON 格式。');
  }
  if (!parsed || parsed.format !== 'si-translate-backup' || parsed.version !== 1) {
    throw new Error('不支持的备份文件格式或版本。');
  }
  if (parsed.mode === 'redacted') {
    return { mode: 'redacted', bundle: redactBundle(validateBundle(parsed.bundle)) };
  }
  if (parsed.mode !== 'encrypted' || !parsed.kdf || !parsed.cipher) {
    throw new Error('加密备份文件字段不完整。');
  }
  const secret = passphrase?.trim() ?? '';
  if (!secret) throw new Error('此备份已加密，请输入解密口令。');
  if (
    parsed.kdf.name !== 'PBKDF2' ||
    parsed.kdf.hash !== 'SHA-256' ||
    !Number.isSafeInteger(parsed.kdf.iterations) ||
    parsed.kdf.iterations < 10_000 ||
    parsed.kdf.iterations > 2_000_000 ||
    parsed.cipher.name !== 'AES-GCM'
  ) {
    throw new Error('不支持的密钥派生或加密参数。');
  }
  let salt: Uint8Array, iv: Uint8Array, data: Uint8Array;
  try {
    salt = fromBase64Url(parsed.kdf.salt);
    iv = fromBase64Url(parsed.cipher.iv);
    data = fromBase64Url(parsed.cipher.data);
  } catch {
    throw new Error('加密备份编码格式无效。');
  }
  if (salt.length < 16 || iv.length !== 12 || data.length < 16) {
    throw new Error('加密备份参数长度无效。');
  }
  let plaintext: ArrayBuffer;
  try {
    const key = await deriveKey(secret, salt, parsed.kdf.iterations);
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, data as BufferSource);
  } catch {
    throw new Error('口令错误或备份文件已损坏，无法解密。');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error('解密后的备份数据格式无效。');
  }
  return { mode: 'encrypted', bundle: validateBundle(decoded) };
}
