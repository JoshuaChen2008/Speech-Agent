# Speech-Agent

一个面向 Windows 11 的本地优先实时字幕桌面工具，带可选的 AI 会议纪要与本机只读字幕 MCP 服务。

开会、看课程或语音口述时，将声音实时转为桌面悬浮字幕并落盘到本机历史；需要复盘或整理结论时，再按需调用大模型生成纪要，或通过本机 MCP 供其他 AI 工具只读检索。

字幕主链路完全独立运行。AI 纪要与 MCP 未配置或发生异常时，不影响字幕采集、显示、保存与导出；字幕原文始终保留。

## 目前的功能

- **实时字幕与双路会议采集**：支持 **系统音频**、**麦克风** 与 **双路会议**（同时采集系统音频「对方」+ 麦克风「我」）三种音源模式，支持暂停、继续、停止与说话人标签显示开关。悬浮字幕窗可拖动、调字号和透明度，锁定后鼠标点击穿透；提供全局快捷键（默认 `Ctrl+Alt+S` 开始/停止、`Ctrl+Alt+H` 显隐字幕窗、`Ctrl+Alt+L` 锁定/解锁穿透）与可选系统托盘常驻。
- **本地优先 + 可选云端识别**：
  - **本地离线 ASR**：基于 `sherpa-onnx` 单阶段中英双语实时模型（`x-asr-160ms` + `silero-vad`，自带标点、低 CPU 占用），并可按需下载离线精修模型（`x-asr-offline`）生成独立精修稿。
  - **云端实时 ASR（可选）**：内置 **阿里云百炼 DashScope**（默认 `paraformer-realtime-v2`，可选 `fun-asr-realtime` 并支持热词表 ID）与 **阿里云旧版 NLS**；云端不可用或断流时支持自动降级回本地识别。
- **实时字幕窗与会议工作台**：
  - **极简实时字幕窗**：滚动查看当前会话字幕，会话结束后可快捷生成纪要。
  - **会议记录与导出**：按时间与关键词/标签检索历史会话，支持在原文与精修稿之间切换查看，导出为 `TXT`、`Markdown` 或 `SRT`。
  - **术语表**：维护常见专有名词与替换词条，仅作用于显示副本与 AI 纪要提示，不篡改入库原文。
  - **AI 会议纪要（可选）**：支持多配置 LLM 模型，按需为会议生成标题、标签与结构化纪要。
- **本机只读字幕 MCP（可选）**：基于官方 `@modelcontextprotocol/sdk` 的 Streamable HTTP 本地服务（仅监听 `127.0.0.1`，默认端口 `47890`，启用 Bearer Token 认证并拒绝跨源请求），提供 `list_sessions` 与 `read_session` 两个只读工具，方便 Claude / Codex 等本地 AI 客户端读取会议记录与当前字幕。

> 每场会话启动后音源模式（系统音频 / 麦克风 / 双路）保持锁定；需要切换音源时，先停止当前会话再开始新会话。

## 从源码启动

需要 **Windows 11 x64、Node.js 22.x 和 npm**。构建原生 Win32/WASAPI 模块还需要 Python 3 和 Visual Studio C++ 构建工具（勾选“使用 C++ 的桌面开发”）。

```powershell
npm ci
npm run electron:install
npm start
```

`npm start` 会先构建渲染界面与原生模块，再启动应用；日常开发迭代在未改动前端与原生代码时可使用 `npm run start:fast` 快速启动。

## 数据与隐私

- 字幕原文、精修稿、术语表与会议纪要保存在本机 SQLite（原文与精修稿分开存放，精修与术语表不会覆盖入库原文）。
- 大模型 API 密钥、云端识别凭据与 MCP Token 通过本机凭据保护保存，不写入明文日志或诊断输出。
- 应用**永不落盘现场音频**（PCM / WAV / 录音片段均不写入数据库、日志或导出文件），内存缓冲用后即释。

## 开发、验证与打包

项目模块路由、工程红线与测试规范见 [AGENTS.md](AGENTS.md)。

```powershell
npm run verify:renderer   # 渲染层 TypeScript 类型检查与 Vite 生产构建
npm run build:native      # 构建 2 个 Win32 C++ 原生模块（caption-input / wasapi-audio）
npm run test:focus -- test/ui/renderer-style-guard.test.js  # 定向单测示例
npm test                  # 构建一次，依次执行全部纯 Node 的 core 与 integration 测试
npm run package:release   # 打包 Windows x64 NSIS 安装器 + 免安装便携 ZIP 并校验成品完整性
npm run verify:package    # 对已打包目录执行纯 Node 的 ASAR、原生插件与 Electron Fuses 校验
```

安装包（`Live-Subtitle-<version>-x64.exe`）、免安装便携压缩包（`Live-Subtitle-<version>-x64.zip`）与解压目录输出在 `.artifacts/release-package/`（模型不随安装包打包，首次使用时在应用内按需下载；当前安装包尚未代码签名）。

### 自动构建与发布（CI/CD）

- **CI（`.github/workflows/ci.yml`）**：每次 PR 与推送到 `main` 自动在 `windows-latest` 执行依赖安装、原生插件构建、渲染层类型检查与构建、全部纯 Node 单测/集成测试，以及 NSIS 安装器 + 便携 ZIP 打包与完整性校验；合入 `main`（或手动触发）后自动上传带 `SHA256SUMS.txt` 的构建产物（保留 14 天）。
- **CD（`.github/workflows/release.yml`）**：支持两种发布方式（均会强制通过全量测试与成品校验，并拒绝覆盖已发布版本的不可变资产）：
  1. **一键手动发布**：合并版本号更新 PR 到 `main` 后，在 GitHub Actions 运行 `Release` 工作流（`mode` 可选 `publish` 正式发布、`draft` 草稿预检，或在任意分支运行 `dry-run` 试跑）。
  2. **Tag 触发发布**：在 `main` 祖先提交上推送与 `package.json` 版本一致的语义化标签（如 `v0.2.0` 或 `v0.2.0-rc.1`），自动创建对应 GitHub Release 并附带安装器、便携 ZIP 与 `SHA256SUMS.txt`。

## License

MIT
