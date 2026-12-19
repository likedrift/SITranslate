# Si Translate（思译）深度问题分析与重构修复规划（v0.11.1）

## 一、项目现状与审计结论概览

当前版本 `0.11.0` 整体架构清晰（零运行时第三方框架依赖、TRUSTED_CONTEXTS 存储隔离、DNR 会话级 WebSocket 鉴权、2 路有序同传流水线与 156 项既有单测全部通过），但在 **MV3 Service Worker 休眠恢复、同文档导航事件处理、双 ASR 模型术语上限协同、时间轴时间戳单调性、许可证签发边界、高频存储序列化性能以及后台模块职责内聚性** 方面存在 **5 项 P0、6 项 P1、5 项 P2** 问题。

根据语义化版本规范（SemVer 2.0.0），本轮聚焦缺陷修复、安全加固、性能优化与内部架构收敛（无破坏性变更与新增权限），目标版本号定为 **`0.11.1`（PATCH）**。

---

## 二、问题清单与优先级划分（第一阶段产出）

### P0：高危缺陷（核心功能阻断、MV3 唤醒失效、越权签发）

| 编号 | 问题摘要 | 代码位置 | 判断依据与触发影响 |
| --- | --- | --- | --- |
| **P0-1** | MV3 后台休眠唤醒后丢失 `videoTabs` 内存状态，视频字幕时间轴与交互全部报错失效 | `src/background.ts:40`<br>`src/background.ts:95-124`<br>`src/background.ts:519-546` | `videoTabs` 仅为内存 `Set<number>`，未写入 `chrome.storage.session`。网站字幕（尤其 0.11.0 YouTube 整轨预译或暂停超过 30 秒）触发 MV3 Service Worker 空闲休眠后唤醒时 `videoTabs` 被清空，`isVideoTab(tabId)` 返回 `false`，导致后续 `transcript:record`（侧边栏记录中断）、`caption:geometry` / `caption:position`（拖拽缩放无法保存）、`caption:quick`（快捷菜单失效）全部抛错拒绝。 |
| **P0-2** | `tabs.onUpdated` 将同页 `#hash` 跳转与 SPA `pushState` 误判为页面重载，误杀任务并中断语音 | `src/background.ts:996-1004`<br>`src/speech-background.ts:320-331` | Chromium 在同文档 `#hash` 跳转及 `history.pushState/replaceState` 时也会触发 `change.status === 'loading'`。`background.ts` 无条件中止该标签页所有 `jobs` 并删除 `taskBudget` 与 `page:${tabId}`，导致仍在运行的 `content.js` 后续动态翻译全部报 `翻译任务已失效，请重新开始。`；`speech-background.ts` 在仅 `#hash` 变化时（`samePage` 为真）也会误调 `suspendRecognition()` 断开 ASR 连接并清空上下文；且真实跨页卸载时未清理 `videoTabs`。 |
| **P0-3** | `3.1 Streaming` 模式下多处场景术语同步未截断至 400 字，导致场景包操作及备份导入崩溃 | `src/background.ts:763,838,856,872,902`<br>（对比 `src/background.ts:253` 与 `src/core/speech.ts:40`） | `GlossaryProfile.terms` 上限为 2,000 字，而 `3.1 Streaming` 在 `validateSpeech` 中强制 `context.length <= 400`。`glossary:save`、`glossary:select`、`glossary:delete`、`glossary:clear` 及 `backup:import` 直接将未截断的 `active.terms` 传入 `normalizeSpeech`，只要术语超 400 字即抛错失败，甚至导致扩展自身导出的合法备份无法重新导入。 |
| **P0-4** | `video.ts` 中 `ensureLayout()` 的 RPC 参数格式错误，持久化字幕布局初始化静默失败 | `src/video.ts:213`<br>`src/video.ts:52`<br>`src/background.ts:442` | `video.ts` 的 `rpc(value)` 直接透传消息对象，而 `ensureLayout()` 误传字符串 `'caption:get'` 而非 `{type:'caption:get'}`。后台 `route()` 校验 `message.type` 抛出 `'无效消息。'` 并被 `catch` 吞掉，导致每次启动字幕或实时语音时首帧渲染及初始 `status.bilingual` 均退回默认配置。 |
| **P0-5** | 许可证签发 Worker 对非 `annual` 字段静默提权为永久版并丢弃 `exp`，且同设备重复激活耗尽席位 | `server/license-worker.mjs:48-55`<br>`server/license-worker.mjs:124-141` | KV 分支 `raw.plan === 'annual' ? 'annual' : 'lifetime'` 未做白名单校验且在非 `annual` 时剥离 `exp`——若 KV 数据 `plan` 拼写错误或漏填但带已过期 `exp`，会直接签发永久有效凭证。此外 Lemon Squeezy `/v1/licenses/activate` 对同 `deviceId` 重复调用非幂等，会重复扣减席位；上游 `fetch` 亦缺少超时与非 JSON 响应保护。 |

### P1：重要问题（数据错位、跨页干扰、性能热点与模型配置脱节）

| 编号 | 问题摘要 | 代码位置 | 判断依据与触发影响 |
| --- | --- | --- | --- |
| **P1-1** | 实时语音与视频跳播的时间轴（Transcript）时间戳串位与乱序，破坏 SRT/VTT 规范 | `src/speech-background.ts:154-156,276`<br>`src/core/transcript.ts:79-142` | ① `speech-background.ts` 用全局 `state.sourceTime` 存最新 ASR 时间戳，2 路流水线译完前句时读取到的已被后句覆盖，且 `3.1 Streaming` 重连后 `begin_time` 归零导致同场时间戳倒退；② `recordTranscriptEntry` 始终末尾 `push`，视频前后 Seek 预译会导致条目非单调排序，导出的 SRT/VTT 时间轴倒序。 |
| **P1-2** | 弹窗视频字幕操作（`video:action`）无条件跨标签页误停正在运行的实时语音 | `src/background.ts:601-604` | `video:action` 未检查 `speech.activeTabId() === tab.id` 即调用 `speech:stop`。标签页 A 正在实时语音同传时，用户在标签页 B 打开弹窗操作网站字幕会直接杀死标签页 A 的语音会话。 |
| **P1-3** | `content.ts` 任意节点移除触发 `document.body` 全页重扫、$O(N^2)$ 包含检查及热重载监听泄漏 | `src/content.ts:45`<br>`src/content.ts:201-230` | ① `removedNodes` 无新增节点时执行 `changed.add(document.body)`，弹幕淘汰或浮层关闭均在 350ms 后触发全页 TreeWalker 与 `getComputedStyle`/`getClientRects` 布局测量；② `nodes.some(other => other.contains(n))` 在大批量变更下为 $O(N^2)$；③ `si-translate:teardown` 未调用 `stop()` 亦未移除全局事件监听，扩展重载后旧实例残留。 |
| **P1-4** | YouTube 字幕轴拉取无超时控制、片头无台词 6 秒误报无字幕，且 HTML 实体解码越界崩溃 | `src/video.ts:493-511,544`<br>`src/core/youtube-subtitles.ts:71-86` | ① `loadYouTubeTimeline` 串行 `fetch` 无超时与取消信号，且先全量 `res.text()` 再截断；② `loadingTimer` 未排除 `ytTimelineActive && timelineCues.length > 0`，长片头视频 6 秒后误报「未读到字幕」；③ `decodeHtmlEntities` 未校验 `0 <= cp <= 0x10FFFF` 与代理项码点，`&#x110000;` 直接抛 `RangeError`，链式替换还会二次解码 `&#38;lt;`。 |
| **P1-5** | 语音专用翻译模型（`speechSettings.profileId`）在弹窗告警、诊断导出及删除配置中脱节 | `src/ui/popup.ts:30-36`<br>`src/speech-background.ts:292`<br>`src/core/speech-diagnostics.ts:2-14`<br>`src/background.ts:593-596` | 弹窗流式关闭告警与 `speech:diagnostics` 均硬编码读 `settings.activeProfileId` 而忽略 `speechSettings.profileId`；`DiagnosticSettings.language` 仅允许 4 种语言，丢弃 `ko/fr/de/es/ru`；删除模型配置后未清理 `speechSettings.profileId` 悬空引用。 |
| **P1-6** | 每条字幕触发 3.5 MB 会话全量序列化测算，且翻译请求关键路径阻塞等待 2 次 `jobHistory` 存储 IPC | `src/core/transcript.ts:145-161`<br>`src/background.ts:75,280-285,367-371` | ① 每条字幕进入 `enforceTranscriptBudget` 都对全部会话执行 `TextEncoder().encode(JSON.stringify(list))`，长会话下每句分配数 MB 内存；② `translate()` 在 `fetch` 前 `await recordJob('queued')` 和 `await recordJob('running')`，凭空增加两次 `storage.session.set` IPC 延迟。 |

### P2：架构优化、边缘鲁棒性与工程规范

| 编号 | 问题摘要 | 代码位置 | 判断依据与触发影响 |
| --- | --- | --- | --- |
| **P2-1** | `glossaryStore` 读写缺少串行锁，且与 `speechSettings.context` 的同步代码分散在 7 处 | `src/background.ts:245-266,465-489,756-879`<br>`src/speech-background.ts:297-308` | 缺少类似 `vocabWrites` 的串行 Promise 锁，快速切换开关/词库存在存储覆盖竞态；7 处重复同步逻辑易失配（如 P0-3）。 |
| **P2-2** | `generateNotes` 绕过 `Scheduler` 与 429 重试且重复协议代码；侧边栏切会话/关闭未清理纪要任务 | `src/core/provider.ts:88-140,166-234`<br>`src/background.ts:218-235,696-722`<br>`src/ui/sidepanel.ts:431,482-516` | AI 纪要（最多 12 段）与场景提炼绕过并发池且无 429 单次退避重试；`provider.ts` 请求与错误处理重复约 65 行；关闭侧边栏未自动取消后台仍在跑的纪要请求，切换会话未重置旧纪要面板。 |
| **P2-3** | 跨上下文 `rpc` 缺少 `{type:string}` 类型约束；页面元数据提取选择器在两处重复维护 | `src/video.ts:52`, `src/content.ts:35`, `src/player-controls.ts:163`<br>`src/background.ts:164-216`, `src/player-controls.ts:311-328` | `rpc(value: unknown)` 允许非消息对象通过编译；YouTube/B 站/Twitch 元数据 DOM 提取在 `background.ts` 与 `player-controls.ts` 复制了两份。 |
| **P2-4** | `stripThinkBlocks` 大写闭合标签失效、`sharedRequests` 合并键未区分实时通道及表单小瑕疵 | `src/core/stream-text.ts:20-35`<br>`src/background.ts:368`<br>`src/ui/welcome.ts:123`<br>`src/ui/options.ts:346` | `</THINK>` 大写闭合标签因大小写敏感 `indexOf` 被当成未闭合思考块导致译文被清空；`sharedRequests` 键未拼入 `isLiveSubtitle`；`welcome.ts` 本地免 Key 判断漏了 `[::1]`；`#speech-workspace` 未监听 `input` 实时刷新地址。 |
| **P2-5** | `.gitignore` 遗漏 `*.log` 与 `scratch/`，且部分设计/说明文档滞后于 0.10–0.11 架构 | `.gitignore:1-6`<br>`DESIGN.md`, `README.md`, `docs/player-controls.md` | 工作区 `debug.log` 与 `scratch/` 未被 `.gitignore` 忽略；文档对 2 路同传流水线、25ms 流式节流、4 次重连、多站控制栏及 YouTube `timedtext` 预译的描述仍停留在早期版本。 |

---

## 三、详细技术方案与修改范围（第二阶段规划）

### 3.1 核心约束（红线，不可违背）
1. **零新增浏览器权限**：不修改 `public/manifest.json` 的 `permissions` / `host_permissions` 范围（仅同步版本号至 `0.11.1`）。
2. **严格用户主动触发**：选中文字、加载页面或挂载播放器按钮绝不自动发起任何网络或模型请求。
3. **页面脚本轻量原则**：`content.ts` 不引入重型模块，保持构建体积精简与主线程 6ms 时间片让出机制。
4. **全程静音自动化测试**：`tests/browser.mjs` 与 `tests/speech-browser.mjs` 严禁移除 `--mute-audio`，严禁播放可听声音或修改系统音量。
5. **代码提交禁令**：未经用户明确允许，严禁执行 `git commit` 或 `git push`。

### 3.2 允许修改与新增的文件范围

- **核心逻辑层（`src/core/`）**：
  - `src/core/speech.ts`：新增辅助函数 ` clipSpeechContextForModel(terms: string, model: string): string`（按 `isStreaming(model) ? 400 : 2000` 安全裁剪术语），供全局统一复用。
  - `src/core/speech-diagnostics.ts`：扩展 `DiagnosticSettings['language']` 覆盖完整的 `SPEECH_LANGUAGES`（9 种语种）。
  - `src/core/youtube-subtitles.ts`：重构 `decodeHtmlEntities` 为单遍正则解码，校验合法 Unicode 标量值（`0 <= cp <= 0x10FFFF` 且排除 `0xD800..0xDFFF`），消除 `RangeError` 与二次解码。
  - `src/core/transcript.ts`：
    - `recordTranscriptEntry` 支持当新条目 `startMs` 早于末尾条目时按 `startMs` 有序插入并修正相邻重叠区间，保证 Seek 跳播场景下 `session.entries` 严格单调不减，确保 SRT/VTT 合法；
    - `enforceTranscriptBudget` 增加轻量 UTF-8 字节上界快速估算（`estimatedUpperBound <= maxBytes` 时 $O(1)$ 直接放行，超出上界时再走精确 `TextEncoder` 编码淘汰），保持边界淘汰行为 100% 兼容现有单测。
  - `src/core/provider.ts`：抽离内部通用 `requestChatCompletion` 底层请求/超时/错误分类函数，消除 `CompatibleAdapter.once` 与 `generateNotes` 的重复协议代码，并为 `generateNotes` 支持利用 `retryDelayMs` 对 429/5xx 执行单次退避重试。
  - `src/core/stream-text.ts`：`stripThinkBlocks` 对 `</think>` 改为大小写不敏感匹配。
  - `src/core/page-metadata.ts`（可选新增纯 DOM 提取小模块，或放入 `src/core/player.ts`）：统一封装页面标题、频道、合集、标签、简介的 DOM 提取函数，供 `player-controls.ts` 与 `background.ts` 共用（注意 `chrome.scripting.executeScript` 注入函数需保持自包含无外部闭包引用，可通过纯数据选择器配置或自包含函数实现）。
- **后台与运行时脚本（`src/`）**：
  - `src/background.ts`：
    - **持久化 `videoTabs`（修复 P0-1）**：将 `videoTabs` 同步持久化至 `chrome.storage.session`（键 `videoTabs`），在 `initialized` 中恢复，在标签页关闭或真正跨文档卸载时清理；
    - **精准区分页面卸载与同文档导航（修复 P0-2）**：维护每个 `tabId` 的无 hash 基准 URL；当 `tabs.onUpdated` 触发 `status === 'loading'` 时：① 绝不在此处无脑中止 `subtitle-live-` 实时语音任务（由 `speech-background.ts` 独立管理）；② 若 `change.url` 仅 `#hash` 变化，直接忽略；③ 若路径变化（可能为 SPA `pushState` 或跨页导航），向 `frameId: 0` 探测 `page:get-status`（或由 `content.ts`/`video.ts` 在 `pagehide` 时主动上报 `page:unload`），仅在旧文档确实卸载或无活跃任务时才清理该页的 `jobs`、`taskBudget`、`page:${tabId}` 与 `videoTabs`；
    - **统一串行化场景包与语音术语同步（修复 P0-3、P2-1）**：引入 `glossaryWrites` 串行 Promise 锁，封装统一的 `mutateGlossaryAndSpeech(...)` 协调器，所有 `glossary:save/select/delete/clear/toggle/promote-page`、`player:context-cycle`、`backup:import` 及 `speech:settings-save` 均经同一锁并使用 `clipSpeechContextForModel` 按当前 ASR 模型裁剪 `speechSettings.context`；删除模型配置（`settings:save`）时若 `speechSettings.profileId` 已不存在，自动清理悬空 `profileId`（修复 P1-5）；
    - **跨标签页语音保护（修复 P1-2）**：`video:action` 先获取当前 `activeTab()`，仅当 `speech.activeTabId() === tab.id` 时才停止该标签页的实时语音；
    - **移除请求关键路径阻塞 IPC & 通道隔离（修复 P1-6、P2-4、P2-2）**：`recordJob` 改为内存即时更新 + 节流/异步串行写入 `storage.session`，不再阻塞 `fetch` 发起；`sharedRequests` 键加入 `isLiveSubtitle(input) ? 'live' : 'std'` 前缀隔离；`generateContextBrief` 与 `transcript:summarize` 接入 `scheduler.enqueue` 共享并发池（优先级低于划词/字幕，高于整页）。
  - `src/speech-background.ts`：
    - **修正同页 `#hash` 导航误断连（修复 P0-2）**：`tabs.onUpdated` 中若 `change.url` 存在且 `samePage(change.url)` 为真（即仅 `#hash` 锚点变化），不触发 `suspendRecognition()`；仅在真正刷新（`change.status === 'loading'` 且 `!change.url`）时挂起并在 `complete` 后恢复；
    - **绑定每句独立单调时间戳（修复 P1-1）**：在 `sourceMeta` 与 `SpeechPiece` 上保存该句自身的 `beginMs` / `endMs`（而非完成翻译时读全局 `state.sourceTime`），并在同场 `sessionId` 重连时维护 `timeOffsetMs` 基数累加，防止重连归零造成时间轴倒退；
    - **修正诊断模型读取（修复 P1-5）**：`speech:diagnostics` 优先按 `speech.profileId` 查找语音专用翻译模型配置，未设置时再回退 `activeProfileId`。
  - `src/content.ts`：
    - **消除纯删除变更的全页重扫与 $O(N^2)$ 过滤（修复 P1-3）**：删除 `removedNodes` 时 `changed.add(document.body)` 逻辑，改为有节点移除时仅调度轻量断开节点 `records` 回收；祖先去重改为 `Set` + `parentNode` 链查找（$O(N \cdot \text{depth})$）；
    - **完善 `si-translate:teardown` 清理（修复 P1-3）**：调用 `stop()`、关闭浮层并卸载本实例注册的所有 `document`/`window` 监听器；
    - **约束 `message` 入参类型（修复 P2-3）**：限制参数为 `{ type: string; [key: string]: unknown }`。
  - `src/video.ts`：
    - **修复 `ensureLayout()` RPC 调用与类型签名（修复 P0-4、P2-3）**：`rpc<CaptionLayout>({ type: 'caption:get' })`，并将 `rpc` 参数类型收紧为 `{ type: string; [key: string]: unknown }`；`overlay()` 复用已加载的 `layout` 避免重复请求闪烁；
    - **加固 `loadYouTubeTimeline` 与 `loadingTimer`（修复 P1-4）**：为 timedtext `fetch` 增加 4.5s 超时与会话取消中止信号，采用流式有界文本读取（超过 2 MB 立即中止，避免大响应体爆内存）；`loadingTimer` 增加 `!ytTimelineActive` 判断，避免长片头误报无字幕；`si-translate:teardown` 同步移除 `pagehide` 监听。
  - `src/player-controls.ts`：收紧 `rpc` 参数类型，复用统一的页面元数据选择器配置。
- **前端界面（`src/ui/`）**：
  - `src/ui/popup.ts`：读取 `speechSettings.profileId` 以准确判断实时语音实际使用的翻译模型是否关闭了 `stream`（修复 P1-5）。
  - `src/ui/sidepanel.ts`：切换 `#session-select` 时若新会话非当前纪要所属会话则自动隐藏/重置 `#summary-box`；监听 `pagehide` 在侧边栏关闭时自动取消在途 `transcript:summarize` 请求避免浪费 Token（修复 P2-2）。
  - `src/ui/options.ts`：`#speech-workspace` 增加 `input` 事件实时同步生成语音服务地址（修复 P2-4）。
  - `src/ui/welcome.ts`：本地回环免 Key 判断补齐 `\[::1\]`（修复 P2-4）。
- **服务端 Worker（`server/`）**：
  - `server/license-worker.mjs`（修复 P0-5）：
    - 严格校验 KV 记录 `raw.plan` 必须为 `'annual'` 或 `'lifetime'`（非法值一律返回 403），且只要 `raw.exp !== undefined` 就必须校验未过期并写入签名载荷；
    - 为 Lemon Squeezy 上游 `fetch` 增加 `AbortSignal.timeout(8000)` 与 JSON 解析异常兜底；当绑定了 `LICENSES_KV` 时按 `ls_bind:<sha256(code)>:<deviceId>` 缓存已激活记录实现同设备幂等重签，避免重复消耗激活席位；
    - 模块级缓存导入后的 Ed25519 `CryptoKey`，并校验必需环境变量绑定。
- **测试、配置与文档**：
  - `.gitignore`：新增 `*.log` 与 `scratch/`（修复 P2-5）。
  - 版本同步（`0.11.0` -> `0.11.1`）：`package.json`、`public/manifest.json`、`options.html`（`#app-version`）、`CHANGELOG.md`。
  - 文档同步：`DESIGN.md`、`README.md`、`docs/player-controls.md` 更新至与当前真实实现一致。
  - 单元测试补充：`tests/` 下新增/扩充针对全部 P0/P1/P2 修复项的回归测试。

---

## 四、分步实施计划（供 `@astra` 执行）

1. **步骤 1：修复 P0 核心阻断与安全问题**
   - 修复 `src/video.ts` 的 `ensureLayout()` RPC 消息结构与类型签名（P0-4）；
   - 实现 `videoTabs` 的 `chrome.storage.session` 持久化与恢复（P0-1）；
   - 重构 `background.ts` 与 `speech-background.ts` 的 `tabs.onUpdated` 导航判定，保护同页 `#hash` 与活跃 SPA 页面不被误杀（P0-2）；
   - 实现 `clipSpeechContextForModel` 与 `glossaryWrites` 统一串行同步器，修复 `3.1 Streaming` 下所有场景包操作与备份导入的 400 字截断问题（P0-3）；
   - 加固 `server/license-worker.mjs` 套餐白名单、过期校验、同设备激活幂等缓存、超时与密钥缓存（P0-5）。
2. **步骤 2：修复 P1 数据正确性、跨页隔离与性能瓶颈**
   - 为实时语音 `SpeechPiece` 绑定单句产生期时间戳与重连单调偏移，并为 `recordTranscriptEntry` 实现按 `startMs` 保序插入（P1-1）；
   - 修复 `background.ts` 中 `video:action` 跨标签页误停其他标签页实时语音的问题（P1-2）；
   - 优化 `src/content.ts`：移除 `removedNodes` 触发的 `document.body` 全页重扫，将祖先包含去重优化为 $O(N \cdot \text{depth})$，补全 `si-translate:teardown` 清理（P1-3）；
   - 为 `loadYouTubeTimeline` 增加 4.5s 超时与有界流式读取，修正 `loadingTimer` 条件，重写安全单遍 `decodeHtmlEntities`（P1-4）；
   - 打通 `speechSettings.profileId` 在 `popup.ts` 流式告警、`speech:diagnostics`、9 语种白名单及模型删除清理中的一致性（P1-5）；
   - 优化 `enforceTranscriptBudget` 字节上界快速路径，并将 `recordJob` 移出翻译请求阻塞关键路径（P1-6）。
3. **步骤 3：落地 P2 架构收敛、边缘修复、文档与版本同步**
   - 收敛 `src/core/provider.ts` 公共聊天补全请求逻辑，`generateNotes` 接入 `Scheduler` 与单次退避重试，完善 `sidepanel.ts` 会话切换与卸载取消（P2-2）；
   - 收紧各端 `rpc` 类型约束、抽离共享元数据选择器配置，修复 `stripThinkBlocks` 大写闭合标签、`sharedRequests` 通道前缀、`welcome.ts` `[::1]` 与 `options.ts` Workspace 实时输入（P2-3、P2-4）；
   - 更新 `.gitignore`、同步架构文档，并将版本号统一升级至 `0.11.1`（`package.json`、`public/manifest.json`、`options.html`、`CHANGELOG.md`）（P2-5）。
4. **步骤 4：全量单元测试与静音浏览器 E2E 验证**
   - 为 P0-1 ~ P0-5、P1-1 ~ P1-6、P2-1 ~ P2-4 编写完整的自动化回归单元测试（含 Worker 单元测试）；
   - 依次运行全部质量门禁命令（注意 Windows PowerShell 下使用 `pnpm.cmd`）。

---

## 五、验收标准（Acceptance Criteria）

1. **静态类型与发布元数据门禁 100% 通过**：
   - `pnpm.cmd run check`（`tsc --noEmit`）零错误；
   - `pnpm.cmd run build -- --zip` 与 `pnpm.cmd run build:pro -- --zip` 构建成功，`content.js` 体积保持轻量（无重型模块混入）；
   - `pnpm.cmd run verify:release -- --check-dist` 校验通过（`0.11.1` 四处版本严格一致，生产包无 loopback WS 权限残留）。
2. **新增与既有单元测试 100% 通过（`pnpm.cmd test`）**：
   - 必须新增覆盖以下场景的断言：
     - `3.1 Streaming` 下含 >400 字术语的场景包保存、切换、删除、清空及备份导出→导入往返不报错；
     - `server/license-worker.mjs` 拒绝非法 `plan` 字段、保留并校验非 `annual` 的 `exp`、同设备重复激活幂等不消耗额外席位；
     - `decodeHtmlEntities` 对 `&#x110000;`、`&#99999999;`、`&#xD800;` 不抛 `RangeError`，且对 `&#38;lt;` 不二次解码；
     - `recordTranscriptEntry` 在 Seek 乱序时间点写入时保持 `entries` 时间戳单调递增，SRT/VTT 导出顺序合法；实时语音流水线并发与重连后时间戳不串位、不倒退；
     - `enforceTranscriptBudget` 在远低于配额时快速返回，超配额时字节级淘汰结果精确无误；
     - `stripThinkBlocks` 兼容 `<THINK>...</THINK>` 大写标签；`diagnosticSettings` 支持全部 9 种 `SPEECH_LANGUAGES` 及 `speechSettings.profileId` 专属翻译模型。
3. **无声浏览器集成测试 100% 通过**：
   - `pnpm.cmd run test:browser` 全部通过（含 Service Worker 休眠重启后视频字幕时间轴/布局交互仍可用、同页 `#hash` / `pushState` 不打断已开启翻译）；
   - `pnpm.cmd run test:speech` 全程 `--mute-audio` 静音全部通过（含跨标签页操作网站字幕不误杀实时语音、同页 `#hash` 变化不断开语音识别）。
4. **Git 工作区合规性**：
   - 不提交、不推送任何代码（`git log` HEAD 不变），不提交密钥、构建产物或测试配置目录。


---

## 六、遗留风险根治规划（v0.11.2 增量迭代）

针对 `v0.11.1` 交付后识别出的两项技术遗留风险（Cloudflare KV 跨边缘节点并发席位竞态、第三方视频站点 `timedtext` PO-Token/多格式与新版播放器 DOM 结构演进风险），制定 **`v0.11.2`（PATCH）** 根治方案如下：

### 6.1 风险一：许可证跨边缘节点强一致席位控制（`server/license-worker.mjs`）
1. **引入 Cloudflare Durable Object 强一致协调器（`export class LicenseSeatCoordinator`）**：
   - 在 `server/license-worker.mjs` 中新增具名导出 `LicenseSeatCoordinator`（兼容 `constructor(ctx, env)` 的 `ctx.storage` / `state.storage`，单实例内串行化所有请求），保留原有默认导出 `worker.fetch`。
   - 当绑定 `env.LICENSES_DO` 时，按 `provider + ':' + sha256(cleanCode)` 路由至全球唯一 Durable Object 实例：
     - **`kv` 订单模式**：先从 `LICENSES_KV` 读取 `order:<code>` 校验 `validLicense(raw, nowSec)`（失败立即 403，不写入任何状态）；在 DO 强一致事务存储中维护已绑定 `devices` 与 `orderEpoch`（支持 KV 中 `resetEpoch` 重置席位及 `revokedDevices` 撤销指定设备），严格原子校验 `devices.includes(deviceId) || devices.length < seats`，持久化至 DO 存储后再尽力回写 `LICENSES_KV` 以便后台查阅。
     - **`lemonsqueezy` 模式**：在 DO 强一致存储中按 `bind:<store>:<deviceId>` 缓存激活凭证并全局合并跨地域并发请求，确保全球任意边缘节点对同一 `(code, deviceId)` 最多仅向 Lemon Squeezy 发起 1 次上游激活请求（若同时绑定 `LICENSES_KV` 则同步回写 `ls_bind:...`）。
2. **加固无 DO 的纯 KV 回退路径**：
   - 当未绑定 `LICENSES_DO` 仅使用 `LICENSES_KV` 时，为 `kv` 订单分支补充实例内按 `order:<code>` 的串行 Promise 锁，消除单实例内并发读写覆盖。
3. **补充部署配置模板与跨实例并发单测**：
   - 新增 `server/wrangler.toml.example`（展示 `LICENSES_DO` Durable Object 绑定、SQLite 类迁移与 `LICENSES_KV` 配置示例，不含任何真实密钥或账号 ID）。
   - 在 `tests/license-worker.test.ts` 中模拟**多边缘节点（KV 延迟最终一致 + 共享 `LICENSES_DO`）高并发激活不同设备与同一设备**，断言绝不超发席位且支持 `resetEpoch` / `revokedDevices`，并覆盖纯 KV 模式的单实例并发锁。

### 6.2 风险二：视频站点字幕接口（PO-Token / WebVTT）与多代播放器 DOM 弹性适配 + 静音冒烟脚本
1. **YouTube `timedtext` PO-Token（`pot`）采集补全与 `WEBVTT` 格式兜底**：
   - `src/core/youtube-subtitles.ts`：
     - 新增 `enrichYouTubeTracks(tracks, observedTimedTextUrls, videoId)`：严格校验 `isValidYouTubeTimedTextUrl` 及 `v === videoId`，当 `captionTracks[i].baseUrl` 缺少 `pot` 参数时，从页面 `PerformanceResourceTiming` 已观测到的同视频 `/api/timedtext` 请求中安全提取 `pot`（及 `potc`）补全至轨道 URL；
     - 新增 `withVttFormat(baseUrl)`（`fmt=vtt`），并在 `parseYouTubeTimedText` 中支持解析 `WEBVTT` 字幕轴（兼容 `HH:MM:SS.mmm` 与 `MM:SS.mmm` 时间戳，剥离提示设置、内联时间标签与实体编码），与 `json3`、`<text>` XML、`srv3` `<p>` XML 形成四重格式兼容。
   - `src/background.ts`（`video:youtube-tracks`，`MAIN` world）：安全读取 `performance.getEntriesByType('resource')` 中最近的 `https://.../api/timedtext` URL 列表（上限 40 条）随轨道元数据返回。
   - `src/video.ts`（`loadYouTubeTimeline`）：先执行 `enrichYouTubeTracks` 再选轨；在共享 4.5 秒超时预算内依次尝试 `json3` -> 原始 `baseUrl` -> `vtt`，仍无结果则无缝回退可见 DOM 字幕模式。
2. **三站多代播放器控制栏与字幕选择器矩阵收敛（`src/core/player.ts`、`src/player-controls.ts`、`src/video.ts`）**：
   - 在 `src/core/player.ts` 集中导出控制栏与可见字幕选择器（不触碰 `content.ts` 以保持普通页面脚本轻量）：
     - **YouTube**：兼容新版 Delhi 分区控制栏（`.ytp-right-controls-left`）与经典 `.ytp-right-controls`，字幕支持 `.caption-visual-line` 与 `.ytp-caption-segment, .ytp-caption-window-container [class*="caption-segment"]`；
     - **B 站**：除主站 `.bpx-player-*` / `.bili-subtitle-x-*` 外，新增**番剧/影视 Squirtle 播放器**（控制栏 `.squirtle-controller-wrap-right`、字幕 `.squirtle-subtitle-item-text`）及旧版 `.bilibili-player-video-*` 兼容；
     - **Twitch**：控制栏兼容 `.player-controls__right-control-group` 与 `[data-a-target="player-controls"] [class*="right-control-group"]`；字幕提取支持无内层 `<span>` 的直接 `<div>` 文本容器，并按**可见叶子节点去重**（父子同时匹配时仅取最内层可见节点，杜绝重复拼接）。
3. **新增全程静音多变体契约与可选在线冒烟脚本（`scripts/smoke-sites.mjs`）**：
   - 在 `package.json` 新增 `"test:smoke": "node scripts/smoke-sites.mjs"`：
     - **全程强制 `--mute-audio`**，使用独立临时浏览器目录，绝不播放声音、绝不触碰用户日常浏览器或系统音量；
     - **离线多代 DOM 契约套件（默认必跑且必须 100% 通过）**：自动校验 YouTube Delhi 控制栏 + `pot` 补全 `WEBVTT` 预译、B 站番剧 Squirtle 控制栏挂载与字幕翻译、Twitch 无 `<span>` 容器单行去重翻译；
     - **可选真实公网探测（传入 `--live` 或 `SITRANSLATE_LIVE_SMOKE=1` 时启用）**：在 12 秒超时与 `--mute-audio` 下访问公开页面检测选择器存活与零崩溃；**严格合规红线**：若遇网络不可达、403/429、登录墙或任何 CAPTCHA / 反爬挑战，**严禁尝试绕过、点击或等待挑战**，立即中止该站点探测并在 `artifacts/smoke-sites.json` 中记录 `skipped_or_gated`。

### 6.3 版本与验收门禁（`v0.11.2`）
- 同步版本号至 `0.11.2`：`package.json`、`public/manifest.json`（零新增权限）、`options.html`、`CHANGELOG.md`，并更新 `DESIGN.md`、`README.md`、`VERIFICATION.md`、`docs/player-controls.md`。
- 验收门禁：`pnpm.cmd run check`、`pnpm.cmd test`、`pnpm.cmd run build -- --zip`、`pnpm.cmd run verify:release -- --check-dist`、`pnpm.cmd run build:pro -- --zip`、`pnpm.cmd run verify:release -- --check-dist`、`pnpm.cmd run build`、`pnpm.cmd run test:browser`、`pnpm.cmd run test:speech`、`pnpm.cmd run test:smoke` 全部退出码为 `0`；工作区保留未提交状态交由技术负责人审查后统一提交推送。


---

## 七、语义成段同传与人体工学字幕表现升级规划（v0.12.0）

针对用户实测反馈的“实时翻译语序碎裂、上下文衔接生硬、长句上屏闪退及多行排版阅读吃力”核心痛点，确立 **“流式非必须，完整成段、意义通顺、上下文恰当、符合人体感”** 的商用级设计准则。本轮包含向下兼容的核心同传成段引擎与字幕视觉形态升级，目标版本号定为 **`0.12.0`（MINOR）**。

### 7.1 四大核心架构与体验升级

#### 1. 语义成段缓冲引擎（Semantic Thought-Group Aggregator）
- **文件范围**：`src/core/utterances.ts`、`src/speech-background.ts`、`popup.html`。
- **分级切句策略（与 `readingMode` 联动）**：
  - `Utterances` 支持双切句配置（`mode: 'streaming' | 'paragraph'`，默认构造参数保持 `'streaming'` 以 100% 兼容既有流式单测；当 `captionLayout.readingMode ?? 'sentence'` 为 `'sentence'` 时，`speech-background.ts` 自动启用 `'paragraph'` 成段模式，并在 `captionLayout` 存储变更时动态同步）：
    - 在 `'paragraph'` 模式下，将单句切块上限由 `36` 提升至 **`92` 加权字**（`PARAGRAPH_CHUNK_CHARS = 92`），不再在 `12` 字 / `850ms` 处抢发未完结的 `final=false` 半截前缀；仅当无标点连续长独白超过 **`72` 加权字且持续 `2800ms`** 时才在自然从句边界做安全兜底切分，杜绝把一句完整的日语（SOV 句尾谓语/否定）或英语复合从句腰斩成两半。
- **ASR 活跃感知的句法完形合并（`SemanticThoughtBuffer`）**：
  - 在 `'paragraph'`（`readingMode === 'sentence'`）模式下，收到 ASR 的 `final=true` 片段时判断句法完形度（`isThoughtIncomplete`）：
    - **已完结句立即放行（零额外延迟）**：若文本具备明确句末终结标点（`[。！？!?…]` 或带右引号终结，且不以逗号或悬空连词/助词结尾），且当前无新 `itemId` 正在说话，**0ms 立即送译**；
    - **未完结分句弹性并段**：若文本无终结标点，或以开放接续标志结尾（日语 `て/で/けど/けれど/だけど/から/ので/のに/たり/ながら/し/ば/たら/なら/について/に関して` 及格助词/系助词 `は/が/を/に/へ/と/や/も`、韩语连接词尾 `고/며/는데/지만/아서/어서/니까`、英语连词/介词/关系词 `and/but/or/so/because/since/although/while/when/if/that/which/who/where/to/for/of/with/about`、或逗号/分号/冒号/破折号），开启 **`1100ms` 句法前瞻窗口**（`CLAUSE_STITCH_HOLD_MS = 1100`）；
    - **说话态智能延展**：若在前瞻窗口内监测到新的 ASR `itemId` 已开始说话（收到非空中间识别或 `preview`），自动等待该紧邻分句完成（总意群上限 `MAX_THOUGHT_CHARS = 96` 加权字、总跨度上限 `MAX_THOUGHT_SPAN_MS = 4200` ms），拼合为**一段完整通顺的话**（`joinSpokenClauses`：拉丁词间补空格，无标点 CJK 分句间自然衔接）后一次性送大模型翻译，使 API 请求次数下降 45%～65%。
    - 在会话 `stop`、`suspendRecognition` 或断线重连时安全清理/刷出缓冲定时器。
- **界面文案更新**：`popup.html` 中 `#caption-reading` 的 `value="sentence"` 选项文案更新为 **`成段顺译（自然连贯 · 推荐）`**（保持存储枚举值 `'sentence'` 不变，无缝兼容历史配置与诊断 Schema）。

#### 2. 「原文 ⇄ 已译译文」双语滑动记忆 + 口语顺句提示词 + 低温度确定性解码
- **文件范围**：`src/core/live-translate.ts`、`src/core/provider.ts`、`src/speech-background.ts`。
- **双语配对对话记忆（`LiveDialogueMemory`）**：
  - 在 `speech-background.ts` 中维护最近 **3 轮已完成双语对话**（`Array<{ source: string; translation: string }>`，总长度受控于 `LIVE_DIALOGUE_MAX_CHARS = 420`，严格满足 `validation.ts` 的 `2500` 字上限），格式化为清晰的 `原文 => 译文` 历史行注入 `block.context`（重置、拖动 seek、重连或停止时同步清空）。
  - **精细化短句上下文策略（`liveRequestContext`）**：
    - 纯语气附和词（`<= 4` 字的纯原文背景，或匹配典型无实义应答词如 `はい/ええ/うん/あと/네/예/嗯/ok/yeah`）继续剥离长历史，防止小模型复读前文（确保既有 `liveRequestContext` 单测 100% 兼容）；
    - 有实际语义的短回应（如双语记忆开启下的 `無理です。`、`違うよ`、`本当？`、`Why not?` 等非纯语气词）保留最近 **1 轮**紧凑双语问答对（`<= 140` 字），配合 `isLiveContextLeak` 防泄漏兜底，解决短句主语与否定指代盲猜问题。
- **商用同传顺句提示词升级（`liveJsonInstruction` / `livePlainInstruction`）**：
  - 在保持提示词精炼（长度严格 `< pagePrompt.length * 0.8` 并保留既有 JSON / plain 协议契约关键字）的前提下，明确要求模型：**忽略口语无意义语气词与口吃重复（`えーと/あの/uh/um`），结合 `block.context` 中的双语前文补全口语省略的主语/指代、纠正 ASR 同音误听、统一专词译法，并重组为自然通顺的地道母语口语句段**。
- **确定性低温度采样（`temperature: 0.2`）**：
  - 在 `CompatibleAdapter.once`（`src/core/provider.ts`）中，当 `profile.disableThinking` 为真（且模型名非 `o1/o3/o4/reasoner` 纯推理模型）时，为字幕与实时同传请求设置 `temperature: 0.2`，降低随机漂移与偶发幻觉。

#### 3. 人体工学阅读驻留算法修复（杜绝长句秒闪）
- **文件范围**：`src/core/live-reader.ts`。
- **修复 `sentence` 模式硬编码 600～1000ms 闪退缺陷**：
  - 新增成段阅读时长函数 `sentenceHoldMs(text: string)`（按人眼 12～14 字/秒阅读速度 + 视线定位开销计算，如 **`clamp(900 + chars * 75, 1200, 5200)`** ms：8 字短句约 `1500ms`，25 字中句约 `2775ms`，45 字长段约 `4275ms`）。
  - 在 `LiveReader.tick` 的 `mode === 'sentence'` 分支中：
    - 仅当 `next.final === true` 时才允许切换；
    - `pending === 1` 时：`hold = sentenceHoldMs(current.text)`，等待至 `Math.min(this.shownAt + hold, Math.max(this.shownAt + Math.min(hold, 2400), next.arrivedAt + 2200))`（既保证 40 字长段至少有 ~2.4–4.2 秒充裕阅读时间，又保证 8 字短句在 1.5s 后顺畅切换）；
    - `pending >= 2` 时（语速极快、后台已积压 ≥2 段成稿）：温和加速至 `Math.max(1150, Math.round(hold * 0.52))`（上限等待 `next.arrivedAt + 1300`），平滑追赶不卡死、亦绝不低于 1.15 秒可读底线。

#### 4. 商用级双槽段落字幕卡片与滚动 CC 稳定器
- **文件范围**：`src/video.ts`、`src/core/subtitles.ts`。
- **去标签化双槽对话卡片**：
  - 移除 `src/video.ts` 中生硬的 `'上一条：'` 文字前缀；将 `.prev-line` 升级为轻量、无前缀干扰的浅色上文缓冲槽（字号 `0.78em`、柔和对比度与细分隔线/底边距），呈现自然的“上文余韵 + 当前主段”双槽同传观感（同步更新 `tests/speech-browser.mjs` 中对旧 `'上一条：'` 字符串的两处断言）。
- **短句居中 / 长段左对齐自适应排版 + 4 行舒适单屏容量**：
  - 当当前译文为单行短句（`<= 24` 个字符且不含换行）时保持居中对齐（`text-align: center; text-wrap: balance`）；
  - 当当前译文为多行完整段落（`> 24` 个字符或含多句/换行）时，为卡片设置 `data-paragraph="true"`，自动切换为**左对齐段落阅读排版**（`text-align: left; text-wrap: pretty; overflow-wrap: break-word`），使每行左侧视线起点严格对齐；
  - 将单页字符容量行数系数由 `3` 行扩展至 **`4` 行**（`Math.max(16, Math.floor((bounds.width - 32) / layout.fontSize) * 4)`），让 70～100 字完整译文尽量一屏完整展示，避免阅读中途自动翻页打断；并为成段切换增加柔和微动效（遵守 `prefers-reduced-motion`）。
- **网站滚动可见 CC 字幕防抖增强（`YouTubeCaptionTracker`）**：
  - 在 `src/core/subtitles.ts` 中：保持带句末标点行 `150ms` 快速发车；当某行已有已译前缀、且新增长的未完结无标点尾巴不足 6 个字符时适度延缓重复送译，并将 `readyToTranslate` 附带的前文上下文扩展至最近 2 行已确认字幕（最多 800 字），减少直播滚动 CC 半句反复推翻重译。

---

### 7.2 验收标准与十道必过门禁（`v0.12.0`）

1. **核心约束不退化**：
   - `public/manifest.json` 零新增权限；`src/content.ts` 保持轻量不引入同传模块；所有自动化浏览器/语音/冒烟测试全程保持 `--mute-audio` 静音；四处版本号（`package.json`、`public/manifest.json`、`options.html`、`CHANGELOG.md`）严格同步为 `0.12.0`。
2. **新增单测与 E2E 回归必测项**：
   - 验证 `'paragraph'`（默认 `sentence` 模式）下：已带终结标点的完整句 0ms 直发；被 600ms 换气切断的日语/英语未完分句（如 `新しいモデルについては` + `実は社内でも議論が続いています。`、`The reason we delayed` + `was never about performance.`）自动合并为 **1 次完整模型请求**；说话态（中间 `preview` 到达）可智能延展合并窗口，静音超时后按时刷出；
   - 验证 `LiveDialogueMemory` 将最近 3 轮 `原文 => 译文` 双语上下文传入后续请求，有实义短回应句可获最近 1 轮问答上下文，纯语气词（`はい。`/`あと。`）仍不带长历史；
   - 验证 `CompatibleAdapter` 在标准非推理模式下携带 `temperature: 0.2`；
   - 验证 `LiveReader` 在 `sentence` 模式下对 40+ 字长段提供 ≥2.4s 舒适阅读保护（不再 0.6～1.0s 秒闪），积压 ≥2 段时温和加速；
   - 验证字幕叠加层去掉 `'上一条：'` 标签前缀、长段落自动启用 `data-paragraph="true"` 左对齐排版、单屏 4 行容量生效。
3. **十道门禁全部退出码为 `0`**：
   `pnpm.cmd run check` → `pnpm.cmd test` → `pnpm.cmd run build -- --zip` → `pnpm.cmd run verify:release -- --check-dist` → `pnpm.cmd run build:pro -- --zip` → `pnpm.cmd run verify:release -- --check-dist` → `pnpm.cmd run build` → `pnpm.cmd run test:browser` → `pnpm.cmd run test:speech` → `pnpm.cmd run test:smoke` + `git diff --check`。
