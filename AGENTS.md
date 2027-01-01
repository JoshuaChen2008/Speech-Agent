# AGENTS.md · Speech-Agent 项目地图与路由

> **唯一长期维护文档**：本文件是整个仓库给 AI 模型使用的唯一长期项目地图与路由入口。改动模块结构、核心入口、常用命令或硬红线时，顺手更新本文件对应条目即可。任务执行期间**允许**按需创建临时过程文档、设计稿或验收报告，但在**确认当前任务完成后必须及时清除**，避免历史文档堆积污染后续模型。
>
> **分支约定**：严禁直接在 `main` 分支修改、提交或推送代码；任何改动都必须先从最新 `main` 切出独立分支（如 `feat/*`、`fix/*`、`chore/*`），验证完成后通过 PR 合并回 `main`（除非用户明确要求直接操作 `main`）。

---

## 1. 项目一句话

Win11 本地实时字幕桌面应用：**Electron 4 窗口 + 原生 Win32/WASAPI 模块 + sherpa-onnx 单阶段本地 ASR（`x-asr-160ms`，可选 `x-asr-offline` 精修，均为 `numThreads=1`）+ 可选阿里云百炼 DashScope / 旧版 NLS（双路会话整体降级）+ clean SQLite v1 字幕历史 + 可选本机只读字幕 MCP Server**。
AI 纪要/大模型配置（`LlmService`）与本机只读字幕 MCP 服务（`SubtitleMcpService`）均是**可选后置系统**，字幕主链路在未配置或服务异常时必须独立完整工作。

---

## 2. 仓库顶层结构

| 目录 / 文件 | 职责 |
|---|---|
| `src/main.js` + `src/main/` | Electron 主进程入口、窗口几何/层级/交互控制、全局快捷键与托盘、IPC 路由、会话协调、模型/存储/术语表/纪要、多配置 `LlmService` 与只读 `SubtitleMcpService` |
| `src/preload/` | 4 个窗口（caption / toolbar / settings / history）的 `contextBridge` 预加载脚本 |
| `src/caption/`、`src/toolbar/`、`src/settings/`、`src/history/` | 4 个渲染进程界面（Vite + React/TS 构建到 `src/renderer-dist/`：`history` 为 M3 极简实时字幕窗；`settings` 为 Material Design 3 桌面主工作台，含 76px Navigation Rail：会议记录 / 术语表 / AI 与 MCP / 设置） |
| `src/ui/shared/` | 跨窗口共享状态 reducer、外观配置、Fluent 图标与 `tokens.css` |
| `src/contracts/` | 主进程/渲染进程/worker 共享数据结构与校验契约（含 `llm-config.js`、`mcp-config.js`、`desktop-ux.js`、`listening-mode.js`） |
| `src/runtime/` | 独立工作进程与运行时：WASAPI 采集、`audio-host`、实时 ASR、离线精修、云端识别路由、clean v1 `storage-worker`（含只读旧库迁移器 `legacy-db-migrator.js`） |
| `native/` | 2 个 Win32 C++ 原生插件：`caption-input`（DwmFlush/窗口命中）、`wasapi-audio`（音频采集与设备枚举） |
| `scripts/` | 开发启动、原生插件构建（`build-*-native.js`）、纯 Node 测试运行器（`run-test-lanes.js`）与成品包校验（`verify-release-package.js`） |
| `test/` | 纯 Node 自动化测试：`contracts`、`main`、`runtime`、`storage`、`ui`（core）+ `integration`（无弹窗跨模块测试） |

---

## 3. 按改动类型快速路由

| 你要改什么 | 直接看这些核心代码 | 优先跑的测试 |
|---|---|---|
| **窗口几何 / 拖动 / 层级 / 穿透 / 快捷键与退出托盘** | `src/main.js`、`src/main/window-layer-controller.js`、`src/main/window-layout-contract.js`、`src/main/manual-window-interaction-controller.js`、`src/main/caption-native-hit-controller.js`、`src/main/caption-input-native.js`、`src/main/caption-lock-shortcut-controller.js`、`src/main/services/desktop-shortcuts-controller.js`、`src/main/services/tray-controller.js`、`src/main/app-icons.js`、`src/assets/icons/*`、`src/contracts/desktop-ux.js`、`native/caption-input/caption_input_native.cc` | `test/main/window-layer-controller.test.js`、`test/main/window-layout-contract.test.js`、`test/main/caption-native-hit-controller.test.js`、`test/main/caption-lock-shortcut-controller.test.js`、`test/contracts/desktop-ux.test.js`、`test/main/desktop-shortcuts-controller.test.js`、`test/main/tray-controller.test.js` |
| **M3 字幕窗 / 纯图标工具条 / M3 主工作台与 Token** | `src/caption/*`、`src/toolbar/*`、`src/settings/*`、`src/ui/shared/caption-reducer.js`、`src/ui/shared/tokens.css`（含 `--md-*` M3 亮/暗色调 token）、`src/ui/shared/appearance.js` | `test/ui/renderer-style-guard.test.js`、`test/ui/caption-state-replacement-ui.test.js`、`test/ui/toolbar-notice-ui.test.js`、`test/ui/settings-react-ui.test.js` |
| **音频采集（WASAPI）/ 音源与设备选择 / 双路会议与电平** | `native/wasapi-audio/wasapi_audio_native.cc`、`src/runtime/wasapi-audio/*`、`src/runtime/audio-host/*`、`src/main/audio-device-service.js`、`src/contracts/audio-devices.js`、`src/contracts/listening-mode.js`、`src/settings/audio-device-pane.tsx` | `test/contracts/audio-devices.test.js`、`test/main/audio-device-service.test.js`、`test/runtime/wasapi-audio.test.js`、`test/ui/audio-source-ui.test.js` |
| **单阶段 X-ASR / 离线精修 / DashScope 与旧版 NLS / 双路原子接管** | `src/runtime/realtime-worker/*`、`src/runtime/refine-worker/*`、`src/runtime/recognition/{recognition-runtime-adapter,recognition-session-router,cloud-audio-buffer}.js`、`dashscope-realtime-provider.js`（不写死模型列表，支持 `/api-ws/v1/inference` 与 `/api-ws/v1/realtime` 双协议及自定义模型 ID）、`nls-realtime-provider.js`、`src/main/recognition/recognition-settings.js`、`src/main/services/model-*.js` | `test/runtime/realtime-worker*.test.js`、`test/runtime/refine-worker.test.js`、`test/runtime/dashscope-realtime-provider.test.js`、`test/integration/nls-recognition-runtime-journey.test.js`、`test/integration/refinement-fallback-journey.test.js` |
| **会话生命周期 / 暂停恢复 / 崩溃守卫** | `src/main/session/session-coordinator.js`、`src/main/services/subtitle-application-runtime.js`、`src/main/services/power-session-guard.js` | `test/integration/caption-session-journey.test.js`、`test/main/session-coordinator*.test.js` |
| **SQLite 存储 / 迁移 / 实时字幕窗与会议工作台 / 术语表 / 纪要** | `src/runtime/storage-worker/{schema,subtitle-store,legacy-db-migrator,protocol,worker-service}.js`、`src/main/services/storage-gateway.js`、`src/main/services/sqlite-session-recorder.js`、`src/main/services/history-service.js`、`src/main/services/{glossary,meeting-summary}-service.js`、`src/main/ipc/meeting-ipc.js`、`src/history/*`、`src/settings/{meetings,glossary}-pane.tsx` | `test/storage/*`、`test/ui/history-ui.test.js`、`test/ui/meetings-glossary-ui.test.js`、`test/main/{glossary,meeting-summary}-service.test.js`、`test/integration/history-review-journey.test.js`、`test/integration/product-sqlite-lifecycle-journey.test.js` |
| **LLM 多配置 / API 密钥与纪要模型设置** | `src/contracts/llm-config.js`、`src/main/services/llm-service.js`、`src/main/ipc/llm-ipc.js`、`src/settings/llm-settings-pane.tsx`、`src/main/security/credential-vault.js` | `test/contracts/llm-config.test.js`、`test/main/llm-service.test.js`、`test/main/model-main-wiring.test.js` |
| **本机只读字幕 MCP（官方 SDK Streamable HTTP）** | `src/contracts/mcp-config.js`、`src/main/services/subtitle-mcp-service.js`、`src/main/ipc/mcp-ipc.js`、`src/settings/mcp-settings-pane.tsx`、`src/main/security/credential-vault.js` | `test/contracts/mcp-config.test.js`、`test/main/subtitle-mcp-service.test.js`、`test/ui/mcp-settings-ui.test.js`、`test/integration/subtitle-mcp-journey.test.js` |
| **IPC 通道 / 权限白名单 / Preload** | `src/main/ipc/channels.js`、`src/main/ipc/access-policy.js`、`src/preload/*` | `test/main/ipc-access-policy.test.js`、`test/ui/window-interaction-preload.test.js` |
| **构建 / 原生插件 / 安装包 / CI 与 CD** | `package.json`、`vite.config.mts`、`electron-builder.config.cjs`、`scripts/build-*-native.js`、`scripts/native-build-freshness.js`、`scripts/verify-release-package.js`、`.github/workflows/{ci,release}.yml` | `npm run verify:renderer`、`npm run build:native`、`npm run test:focus -- test/main/verify-release-package.test.js`、`npm run package:release` |

---

## 4. 不可违反的工程红线与易踩坑

1. **字幕独立运行**：任何 LLM、后置总结或本机 MCP 故障（含端口占用）/未配置都不得阻塞或破坏字幕采集、显示、持久化与历史导出。
2. **永不落盘现场音频**：PCM、WAV、录音片段、音频文件路径一律不得写入 SQLite、日志、导出或诊断文件；内存缓冲用完释放。
3. **会话音源模式锁定（`mic` / `loopback` / `dual`）**：每个会话启动后模式固定为 `mic`、`loopback` 或 `dual`（并发采集系统音频=`对方` + 麦克风=`我`），运行中不可直接切源；换源必须先停当前会话再开新会话。
4. **原文不可被精修或术语表抹掉**：`segments.text` 会被精修覆盖，首次 `final` 原文靠 `segments.first_event_order` 回查 `caption_events`；术语表纠正仅用于显示副本与 AI 纪要提示，绝不篡改入库原文。`refined` / `translated` 事件不得开启已淘汰的新字幕段（主进程与 renderer reducer 必须一致）。
5. **SQLite 迁移 fail-closed**：严禁直接修改 `INITIAL_SCHEMA_SQL`（会触发 checksum 校验拒绝打开旧库），加表/加列必须新增 migration 版本。
6. **严格 IPC 白名单**：`history-service` 等接口使用 `exactObject` 校验，扩展字段须同步改 `src/main/ipc/access-policy.js`、对应 `src/preload/*.js` 和 renderer 调用方。
7. **`caption` 渲染层禁用顶层 `shell` 命名**：preload 的 `contextBridge` 已占用全局 `shell`，同名顶层 `const` 会导致渲染页白屏。
8. **隐私与本地安全边界**：诊断与测试输出不得泄露 API 密钥、MCP Bearer Token、用户本机绝对路径或未授权正文；MCP 仅绑定 `127.0.0.1`、严格校验回环 `Host` / 拒绝跨源 `Origin` / `timingSafeEqual` Bearer 认证，仅提供只读 `list_sessions` 与 `read_session` 2 个工具。
9. **默认退出与说话人开关约定**：`closeToTray` 默认为 `false`（关闭主工具条直接退出并有界收尾），仅显式开启托盘常驻时才隐藏到托盘；工具条关闭按钮图标始终保持 `×`，仅用悬停提示区分行为。`showSpeakerLabels` 默认为 `true`（仅影响 UI 展示，绝不篡改数据库原文）。
10. **分支与 PR 纪律**：动手改代码前必须先从最新 `main` 切出特性/修复分支，不得直接在 `main` 提交或推送，统一经 PR 合并。
11. **性能优化先打点再动手，禁止盲目懒加载**：排查冷启/卡顿前必须在真实 Electron 进程实测 `Module._load` 耗时与依赖 fan-in（区分模块自身耗时与替下游共享契约垫付的首次加载，例如 `./config` 自身仅 `<1ms`，真正耗时的是首次加载的共享 `src/contracts/index.js`）。重型第三方可选依赖（如 `src/main/services/subtitle-mcp-service.js` 中的 `zod`）必须留在按需入口（`loadMcpSdk()`）内，不要放到顶层 `require`（否则会被 `mcp-ipc.js` 等间接拉入）；而十毫秒级小内部模块（如 `llm-service`、`meeting-summary-service`）不要强行懒加载，也不要随意打破「窗口创建时 `coordinator` 已非空」的不变量。
    - **本地 ASR 与兼容性**：Meteor Lake Core Ultra 9 185H 实测 ONNX Runtime 在 `numThreads > 1` 时自旋显著推高空闲与识别 CPU，实时与精修保持 `numThreads = 1`。保留 `MANIFEST_VERSION = 1` 以复用已安装模型的 `.ready.json`，冻结 `NLS_PARAMETERS` 以兼容历史 SQLite 记录。
12. **修改配置默认值不会覆盖已落盘的 `config.json`**：凡是曾写入 `%APPDATA%\live-subtitle-agent\config.json` 的字段（如 `closeToTray`）变更默认值或语义时，仅改 `DEFAULT_CONFIG` 只对新安装生效，不会自动更新老用户本机磁盘上的旧值；变更时必须同步检查已有配置，必要时通过显式迁移或提醒用户重置处理。

---

## 5. 常用开发与验证命令

```powershell
npm start                          # 构建 renderer + 原生插件并启动应用
npm run start:fast                 # 跳过重复构建直接启动已编译应用（开发迭代常用）
npm run verify:renderer            # TS 类型检查 + Vite 生产构建
npm run build:native               # 构建 2 个 Win32 C++ 原生插件（caption-input / wasapi-audio）

npm run test:focus -- test/ui/renderer-style-guard.test.js  # 定向跑单个测试（不自动构建）
npm run test:core                  # 跑 contracts / main / runtime / storage / ui 单测
npm run test:integration           # 跑纯 Node 跨模块集成测试
npm test                           # 默认完整回归（verify:renderer + core + integration，全程纯 Node 无弹窗）
npm run package:release            # 打包 Windows x64 NSIS 安装器 + 免安装便携 ZIP 并运行纯 Node 成品校验
npm run verify:package             # 单独对 .artifacts/release-package/ 执行 ASAR/原生插件/Fuses 完整性校验
```

- **测试原则**：自动化测试保持**纯 Node 无桌面弹窗**（UI 逻辑用 jsdom 测），禁止新增拉起真实 Electron 前台窗口做脚本点击的测试；已修完的一次性历史 bug 专项回归不再长期堆积。
- 平时小改动优先 `npm run test:focus -- <受影响测试>`，改了前端渲染层需先 `npm run verify:renderer`。
- 新增测试放在 `test/{contracts,main,runtime,storage,ui,integration}` 对应目录（由 `scripts/run-test-lanes.js` 自动发现）。
