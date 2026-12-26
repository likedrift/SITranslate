import type { Settings, TranslationResult } from '../core/types';
import { endpointFor } from '../core/validation';
import { isStreaming, normalizeSpeech, type SpeechSettings } from '../core/speech';
import { rpc, el, value, languageOptions, openSidePanelDirect } from './client';

const PRESETS: Record<string, { name: string; type: 'deepseek' | 'compatible'; baseUrl: string; model: string; disableThinking: boolean }> = {
  deepseek: { name: 'DeepSeek', type: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', disableThinking: true },
  dashscope: { name: '阿里云百炼', type: 'compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash', disableThinking: true },
  openai: { name: 'OpenAI', type: 'compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', disableThinking: false },
  openrouter: { name: 'OpenRouter', type: 'compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.0-flash-001', disableThinking: false },
  ollama: { name: '本地 Ollama', type: 'compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', disableThinking: false }
};

let selectedType: 'deepseek' | 'compatible' = 'deepseek';
let selectedName = 'DeepSeek';
let selectedDisableThinking = true;
let activePresetKey = '';
let currentWindowId: number | undefined;

function setStatus(id: string, text: string, state = '') {
  const node = el(id);
  node.textContent = text;
  node.className = state ? `field-status ${state}` : 'field-status';
}

function setActivePresetChip(key: string) {
  activePresetKey = key;
  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.preset === key));
  });
}

function matchPresetByUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  for (const [key, preset] of Object.entries(PRESETS)) {
    if (preset.baseUrl.replace(/\/+$/, '') === clean) return key;
  }
  return '';
}

async function init() {
  chrome.windows?.getCurrent().then(win => { currentWindowId = win.id; }).catch(() => {});
  languageOptions(el<HTMLSelectElement>('w-target'));
  const settings = await rpc<Settings>('settings:get');
  const active = settings.profiles.find(p => p.id === settings.activeProfileId) ?? settings.profiles[0];
  selectedType = active.type;
  selectedName = active.name;
  selectedDisableThinking = active.disableThinking;
  el<HTMLInputElement>('w-base-url').value = active.baseUrl;
  el<HTMLInputElement>('w-model').value = active.model;
  el<HTMLInputElement>('w-api-key').value = active.apiKey;
  el<HTMLSelectElement>('w-target').value = settings.target;
  setActivePresetChip(matchPresetByUrl(active.baseUrl));

  const speech = await rpc<SpeechSettings>('speech:settings-get');
  el<HTMLInputElement>('w-speech-key').value = speech.apiKey;
  el<HTMLSelectElement>('w-speech-lang').value = speech.language;
  if (speech.endpoint.includes('dashscope-intl') || speech.endpoint.includes('.ap-southeast-1.')) {
    el<HTMLSelectElement>('w-speech-region').value = 'ap-southeast-1';
  }
}

document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.preset ?? '';
    const preset = PRESETS[key];
    if (!preset) return;
    const prevUrl = value('w-base-url').trim();
    selectedType = preset.type;
    selectedName = preset.name;
    selectedDisableThinking = preset.disableThinking;
    el<HTMLInputElement>('w-base-url').value = preset.baseUrl;
    el<HTMLInputElement>('w-model').value = preset.model;
    if (prevUrl.replace(/\/+$/, '') !== preset.baseUrl.replace(/\/+$/, '')) {
      el<HTMLInputElement>('w-api-key').value = '';
    }
    setActivePresetChip(key);
    setStatus('w-step1-status', key === 'ollama' ? '已载入本地 Ollama 预设，可留空 API Key。' : `已载入 ${preset.name} 预设，请粘贴 API Key 后保存。`, 'dirty');
  });
});

el('w-base-url').addEventListener('input', () => {
  const url = value('w-base-url').trim();
  const matched = matchPresetByUrl(url);
  setActivePresetChip(matched);
  if (matched) {
    const preset = PRESETS[matched];
    selectedType = preset.type;
    selectedName = preset.name;
    selectedDisableThinking = preset.disableThinking;
  } else {
    selectedType = /api\.deepseek\.com/i.test(url) ? 'deepseek' : 'compatible';
    selectedDisableThinking = /deepseek|dashscope/i.test(url);
    try { selectedName = new URL(url).hostname; } catch { selectedName = '自定义服务'; }
  }
});

el('w-toggle-key').addEventListener('click', () => {
  const input = el<HTMLInputElement>('w-api-key');
  input.type = input.type === 'password' ? 'text' : 'password';
  el('w-toggle-key').textContent = input.type === 'password' ? '显示' : '隐藏';
});

el('w-toggle-speech-key').addEventListener('click', () => {
  const input = el<HTMLInputElement>('w-speech-key');
  input.type = input.type === 'password' ? 'text' : 'password';
  el('w-toggle-speech-key').textContent = input.type === 'password' ? '显示' : '隐藏';
});

async function saveStep1(runTest: boolean) {
  const baseUrl = value('w-base-url').trim();
  const model = value('w-model').trim();
  const apiKey = value('w-api-key').trim();
  const target = value('w-target');
  if (!baseUrl || !model) { setStatus('w-step1-status', '请填写服务地址和模型名称。', 'error'); return; }
  let permission: string;
  try { permission = endpointFor(baseUrl).permission; }
  catch (err) { setStatus('w-step1-status', (err as Error).message, 'error'); return; }

  if (!apiKey && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(baseUrl).hostname)) {
    setStatus('w-step1-status', '请先粘贴 API Key。', 'error');
    return;
  }
  const grant = chrome.permissions.request({ origins: [permission] });
  el<HTMLButtonElement>('w-save-test').disabled = true;
  el<HTMLButtonElement>('w-save-only').disabled = true;
  try {
    if (!await grant) throw new Error('未授予该接口域名的访问权限。');
    const fresh = await rpc<Settings>('settings:get');
    const candidate = structuredClone(fresh);
    const active = candidate.profiles.find(p => p.id === candidate.activeProfileId) ?? candidate.profiles[0];
    Object.assign(active, {
      name: activePresetKey ? PRESETS[activePresetKey].name : selectedName,
      type: selectedType,
      baseUrl,
      model,
      apiKey,
      disableThinking: selectedDisableThinking
    });
    candidate.target = target;
    await rpc('settings:save', { settings: candidate });
    await chrome.storage.local.set({ onboardingPending: false });
    if (!runTest) {
      setStatus('w-step1-status', '配置已保存，可直接使用翻译。', 'success');
      return;
    }
    setStatus('w-step1-status', '配置已保存，正在测试连接…');
    const result = await rpc<TranslationResult>('translate', {
      input: {
        kind: 'test',
        taskId: crypto.randomUUID(),
        requestId: crypto.randomUUID(),
        profileId: active.id,
        target,
        blocks: [{ id: 'welcome', context: '', segments: [{ id: 'hello', text: 'Hello, Si Translate!' }] }]
      }
    });
    setStatus('w-step1-status', `连接成功：${result.segments[0]?.text ?? 'OK'}`, 'success');
  } catch (err) {
    setStatus('w-step1-status', err instanceof Error ? err.message : '保存失败。', 'error');
  } finally {
    el<HTMLButtonElement>('w-save-test').disabled = false;
    el<HTMLButtonElement>('w-save-only').disabled = false;
  }
}

el('w-save-test').addEventListener('click', () => void saveStep1(true));
el('w-save-only').addEventListener('click', () => void saveStep1(false));

el('w-save-speech').addEventListener('click', async () => {
  const apiKey = value('w-speech-key').trim();
  if (!apiKey) { setStatus('w-step2-status', '请先粘贴百炼语音 API Key，或直接跳过此步。', 'error'); return; }
  const language = value('w-speech-lang') as SpeechSettings['language'];
  const region = value('w-speech-region');
  const host = region === 'ap-southeast-1' ? 'dashscope-intl.aliyuncs.com' : 'dashscope.aliyuncs.com';
  try {
    const existing = await rpc<SpeechSettings>('speech:settings-get');
    let endpoint = existing.endpoint;
    if (!isStreaming(existing.model) && !/\.maas\.aliyuncs\.com/i.test(existing.endpoint)) {
      endpoint = `wss://${host}/api-ws/v1/realtime`;
    } else if (/\.maas\.aliyuncs\.com/i.test(existing.endpoint)) {
      endpoint = existing.endpoint.replace(/\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com/i, `.${region}.maas.aliyuncs.com`);
    }
    const next = normalizeSpeech({
      ...existing,
      apiKey,
      language,
      endpoint
    });
    await rpc('speech:settings-save', { settings: next });
    setStatus('w-step2-status', '语音配置已保存。', 'success');
  } catch (err) {
    setStatus('w-step2-status', err instanceof Error ? err.message : '保存失败。', 'error');
  }
});

el('open-options').addEventListener('click', () => void chrome.runtime.openOptionsPage());
el('w-open-sidepanel').addEventListener('click', () => {
  void openSidePanelDirect(currentWindowId !== undefined ? { windowId: currentWindowId } : undefined).catch(() => {});
});
el('w-finish').addEventListener('click', async () => {
  await chrome.storage.local.set({ onboardingPending: false });
  window.close();
});

void init().catch(err => setStatus('w-step1-status', String(err.message), 'error'));
