# Speech-Agent

一个 Windows 11 桌面字幕工具，带一个按需开启的 AI 助手。

开会、看课程，或者对着麦克风说话时，把内容转成屏幕上的字幕。听的时候看字幕，之后查记录；需要整理内容时，再让助手做会话总结、回答问题。

字幕独立运行。助手的结果另存，字幕原文保留。

## 目前的功能

- **实时字幕**：选择系统音频或麦克风音频，支持暂停、继续和停止。字幕窗可以拖动、调字号和透明度，锁定后鼠标点击穿透。
- **字幕记录**：按时间查看，导出为 TXT、Markdown 或 SRT。默认读取字幕原文，精修稿单独保存，可以切换查看。
- **字幕助手**：选定会话或日期范围，对已保存字幕做总结和问答。生成记录可以回看，运行中可以取消。
- **我的记忆**：由你确认哪些项目事实、决定、待办或偏好值得长期保留。新记忆以 Markdown 文件保存，目录由你选择；在外部改过内容后，重新确认才会被助手引用。
- **记忆导出与共享**：选中已确认的记忆，预览后复制或导出 Markdown / JSON；也有按条授权的本机只读 MCP 接口。

一场会话只用一种音频来源。要换来源，先停止，再开始新会话。

## 从源码启动

需要 **Windows 11 x64、Node.js 22.x 和 npm**。原生模块构建还需要 Python 3 和 Visual Studio C++ 构建工具（选择“使用 C++ 的桌面开发”）。

```powershell
npm ci
npm run electron:install
npm start
```

`npm start` 会先构建界面和原生模块，再启动应用。

## 数据怎么保存

字幕记录保存在本机 SQLite 中，原文与精修稿分开，助手产物不覆盖原文；个人记忆正文保存在用户选定目录的 Markdown 文件里。应用**不保存现场音频**，识别缓冲用后释放。

## 开发与验证

项目模块路由、硬约束与常见注意事项见 [AGENTS.md](AGENTS.md)。

```powershell
npm run verify:renderer   # 界面类型检查与生产构建
npm run test:focus -- test/ui/renderer-style-guard.test.js  # 定向示例
npm test                  # 构建一次，依次执行全部纯 Node 的 core 与 integration 测试
npm run package:release   # 构建 Windows x64 安装器
```

安装器输出在 `.artifacts/release-package/`，模型不随安装器打包。当前安装器尚未签名。

## License

MIT
