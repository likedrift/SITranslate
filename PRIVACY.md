# 隐私政策 · Privacy Policy

最后更新日期 / Last Updated: 2026-11-29

## 中文说明

**思译（Si Translate）** 是一款本地优先、自带密钥（BYOK）的浏览器翻译扩展。我们严格遵循最小数据访问与用户主动触发原则：

1. **无自有中转服务器与遥测收集**
   - 思译不设任何账号系统、广告 SDK、第三方统计或后台遥测。
   - 您的网页文本、划词内容、视频字幕与标签页音频 **绝不会** 发送给思译开发者，仅在您明确点击翻译、开启视频字幕/实时语音或主动点击「AI 纪要」「AI 提炼背景」后，由浏览器直接发送至您自行配置的大模型或语音识别服务商接口（例如 DeepSeek、OpenAI 兼容接口、阿里云百炼 DashScope）。
   - 若您主动开启「提炼背景时优先检索维基百科（Wiki）」并点击提炼，扩展仅会向公开的维基百科 API（`zh / en / ja.wikipedia.org`）查询提炼后的简短主题词（不携带 Cookie 或用户凭证），以获取词条首段作为真实参考背景；未开启时不会向任何百科站点发请求。
2. **本地持久化数据清单与删除方式（`chrome.storage.local` · `TRUSTED_CONTEXTS` 隔离）**
   - **模型与语音配置**：API Key、模型地址、偏好设置与场景术语包（`settings`、`speechSettings`、`glossaryStore`、`captionLayout`），仅扩展界面与后台可访问，网页脚本无法读取。
   - **双语字幕时间轴记录（`transcriptIndex` 和 `transcriptSession:<id>`，迁移成功后清除旧 `transcriptSessions`）**：在您主动开启视频字幕或实时语音翻译时，本地保存最近最多 10 场（总计不超过 3.5 MB，超额自动按时间淘汰）的字幕原文、译文、时间戳、视频页面标题与 URL，用于在侧边栏回看、点击跳转及导出字幕稿。您可随时在侧边栏删除单场记录或卸载扩展清除。
   - **个人生词本（`vocabItems`）**：仅当您主动点击「☆ 收藏」时，本地保存所选词条、译文、上下文、来源页面标题与 URL（最多 2,000 条）。您可随时在侧边栏逐条移除或一键清空。
   - **离线 Pro 许可证（`licenseToken`）**：如您选择激活思译 Pro，本机仅保存经过 `Ed25519` 签名的离线凭证（可能包含订单 ID、套餐类型、有效期及可选脱敏邮箱），日常使用在本地完成离线验签，**不产生任何后台联网上报**；您可随时在设置页「解除激活」立即清除。
3. **严格的按需触发边界**
   - 浏览普通网页或仅用鼠标选中文字 **不会** 产生任何网络请求；只有明确点击翻译按钮或开启视频/语音开关时才会发起调用。
   - 实时语音翻译仅在用户主动开启时采集当前单个标签页的播放声音（`tabCapture`），**永不访问麦克风或摄像头**，也不在本地持久化保存音频录音；点击停止、关闭标签页或切换页面时立即释放音轨与临时会话鉴权。
4. **会话缓存与匿名诊断**
   - 译文缓存与本地延迟诊断保存在 `chrome.storage.session` 中，关闭浏览器后自动销毁；导出的诊断 JSON 仅包含匿名耗时数字指标，不含原文、译文、音频、网址或 API Key。
   - 配置备份支持「脱敏导出（移除所有 API Key）」及「本地口令 `PBKDF2 + AES-GCM` 加密导出」，备份文件仅保存至用户本地磁盘。

---

## English Summary

**Si Translate** is a local-first, Bring-Your-Own-Key (BYOK) browser extension:

1. **Zero Developer Servers or Telemetry**: We do not collect, log, store, or transmit your browsing history, page content, audio, or API keys to any developer-operated telemetry server.
2. **Direct User-Configured API Calls**: Page text, captions, summaries, and tab audio are sent directly from your browser to the LLM / ASR endpoints you configure, and **only** after an explicit user action. Selection alone never sends text.
3. **Local-Only Persistent Storage (`chrome.storage.local`, `TRUSTED_CONTEXTS`)**:
   - API keys, provider profiles, caption preferences, and glossary packs (`settings`, `speechSettings`, `glossaryStore`, `captionLayout`).
   - Bounded recent bilingual caption timelines (`transcriptIndex` and `transcriptSession:<id>`, replacing `transcriptSessions` after successful migration, up to 10 sessions / 3.5 MB cap, containing video title, URL, timestamps, source, and translation) for SidePanel review and export — deletable anytime in SidePanel.
   - User-starred vocabulary entries (`vocabItems`, up to 2,000 items, containing term, translation, context, source title, and URL) — removable anytime in SidePanel.
   - Optional offline-verified Ed25519 Pro license token (`licenseToken`, may contain order ID, plan, expiry, and optional email) — verified locally with zero network calls; removable anytime via "Deactivate".
4. **Ephemeral Tab Audio**: Live speech translation uses `chrome.tabCapture` on the active tab only while explicitly enabled, never accesses your microphone or camera, and never stores audio recordings.
