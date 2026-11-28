import type { Settings, TranslationResult } from '../core/types';
import { endpointFor } from '../core/validation';
import { DEFAULT_SPEECH, normalizeSpeech, type SpeechSettings } from '../core/speech';
import { rpc, el, value, languageOptions } from './client';

const PRESETS: Record<string, { name: string; type: 'deepseek' | 'compatible'; baseUrl: string; model: string; disableThinking: boolean }> = {
  deepseek: { name: 'DeepSeek', type: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', disableThinking: true },
  dashscope: { name: '阿里云百炼', type: 'compatible', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash', disableThinking: true },
  openai: { name: 'OpenAI', type: 'compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', disableThinking: false },
  openrouter: { name: 'OpenRouter', type: 'compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.0-flash-001', disableThinking: false },
  ollama: { name: '本地 Ollama', type: 'compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', disableThinking: false }
};

let settings: Settings;
let selectedType: 'deepseek' | 'compatible' = 'deepseek';
let selectedName = 'DeepSeek';
let selectedDisableThinking = true;

function setStatus(id: string, text: string, state = '') {
  const node = el(id);
  node.textContent = text;
  node.className = state ? `field-status ${state}` : 'field-status';
}

async function init() {
  languageOptions(el<HTMLSelectElement>('w-target'));
  settings = await rpc<Settings>('settings:get');
  const active = settings.profiles.find(p => p.id === settings.activeProfileId) ?? settings.profiles[0];
  selectedType = active.type;
  selectedName = active.name;
  selectedDisableThinking = active.disableThinking;
  el<HTMLInputElement>('w-base-url').value = active.baseUrl;
  el<HTMLInputElement>('w-model').value = active.model;
  el<HTMLInputElement>('w-api-key').value = active.apiKey;
  el<HTMLSelectElement>('w-target').value = settings.target;

  const speech = await rpc<SpeechSettings>('speech:settings-get');
  el<HTMLInputElement>('w-speech-key').value = speech.apiKey;
  el<HTMLSelectElement>('w-speech-lang').value = speech.language;
  if (speech.endpoint.includes('dashscope-intl')) el<HTMLSelectElement>('w-speech-region').value = 'ap-southeast-1';
}

document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach(btn => {
  btn.addEventListener('click', () => {
    const preset = PRESETS[btn.dataset.preset ?? ''];
    if (!preset) return;
    selectedType = preset.type;
    selectedName = preset.name;
    selectedDisableThinking = preset.disableThinking;
    el<HTMLInputElement>('w-base-url').value = preset.baseUrl;
    el<HTMLInputElement>('w-model').value = preset.model;
    setStatus('w-step1-status', `已载入 ${preset.name} 预设，请粘贴 API Key 后保存。`, 'dirty');
  });
});

el('w-toggle-key').addEventListener('click', () => {
  const input = el<HTMLInputElement>('w-api-key');
  input.type = input.type === 'password' ? 'text' : 'password';
  el('w-toggle-key').textContent = input.type === 'password' ? '显示' : '隐藏';
});

async function saveStep1(runTest: boolean) {
  const baseUrl = value('w-base-url').trim();
  const model = value('w-model').trim();
  const apiKey = value('w-api-key').trim();
  const target = value('w-target');
  if (!baseUrl || !model) { setStatus('w-step1-status', '请填写服务地址和模型名称。', 'error'); return; }
  if (!apiKey && !/127\.0\.0\.1|localhost/.test(baseUrl)) { setStatus('w-step1-status', '请先粘贴 API Key。', 'error'); return; }

  let permission: string;
  try { permission = endpointFor(baseUrl).permission; }
  catch (err) { setStatus('w-step1-status', (err as Error).message, 'error'); return; }

  const grant = chrome.permissions.request({ origins: [permission] });
  el<HTMLButtonElement>('w-save-test').disabled = true;
  el<HTMLButtonElement>('w-save-only').disabled = true;
  try {
    if (!await grant) throw new Error('未授予该接口域名的访问权限。');
    const candidate = structuredClone(settings);
    const active = candidate.profiles.find(p => p.id === candidate.activeProfileId) ?? candidate.profiles[0];
    Object.assign(active, { name: selectedName, type: selectedType, baseUrl, model, apiKey: apiKey || 'ollama', disableThinking: selectedDisableThinking });
    candidate.target = target;
    await rpc('settings:save', { settings: candidate });
    await chrome.storage.local.set({ onboardingPending: false });
    settings = await rpc<Settings>('settings:get');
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
  const language = value('w-speech-lang') as SpeechSettings['language'];
  const region = value('w-speech-region');
  const host = region === 'ap-southeast-1' ? 'dashscope-intl.aliyuncs.com' : 'dashscope.aliyuncs.com';
  try {
    const next = normalizeSpeech({
      ...DEFAULT_SPEECH,
      apiKey,
      language,
      endpoint: `wss://${host}/api-ws/v1/realtime`
    });
    await rpc('speech:settings-save', { settings: next });
    setStatus('w-step2-status', '语音配置已保存。', 'success');
  } catch (err) {
    setStatus('w-step2-status', err instanceof Error ? err.message : '保存失败。', 'error');
  }
});

el('open-options').addEventListener('click', () => void chrome.runtime.openOptionsPage());
el('w-open-sidepanel').addEventListener('click', () => void rpc('sidepanel:open').catch(() => {}));
el('w-finish').addEventListener('click', async () => {
  await chrome.storage.local.set({ onboardingPending: false });
  window.close();
});

void init().catch(err => setStatus('w-step1-status', String(err.message), 'error'));
