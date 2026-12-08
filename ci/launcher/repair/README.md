# DSH 客户端一键修复引擎

随 Windows 启动器分发的只读诊断、可回滚修复与后台崩溃监控脚本。

## 入口

启动器主界面的「一键修复 DSH 客户端」按钮打开修复窗口，提供：

- **扫描**：只读检查实例目录、profile 覆盖、锁/桥接文件、GPU/Code Cache、日志与 Windows 事件。
- **执行修复**：二次确认后，只处理可自动回滚的项目；所有改动先移入 `repair\recycle\<时间戳>` 或保留 `.bak-repair-<时间戳>`。
- **后台监控**：启动独立 PowerShell 监控进程，跟踪客户端 PID；退出或崩溃时写入 `repair\monitor\crashes\`。

也可以直接调用脚本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\repair\Repair-DshClient.ps1 `
  -Action Scan -InstanceName main `
  -DshHome "$env:APPDATA\@Weng-ai\dsh-desktop\instances\main\dsh-home" `
  -DataRoot "$env:APPDATA\@Weng-ai\dsh-desktop" `
  -ExecutablePath "D:\DSH\DeepSeek Harness.exe" `
  -ReportRoot "$env:APPDATA\@Weng-ai\dsh-desktop\repair"
```

`-Action Repair` 必须同时传 `-Confirm`；`-Action Monitor` 需要 `-ProcessId`。

## 安全边界

- 扫描不结束进程、不修改文件。
- 客户端运行中拒绝清理单例锁、桥接文件、GPU/Code Cache 和监控锁。
- 不删除 `sessions`、`.credentials.yaml`、`profiles` 或插件目录；不自动升级 profile、不安装/删除插件、不替换客户端文件。
- `cua-*` 平台覆盖只删除当前平台不兼容的条目，并保留带时间戳的备份。
- 不自动结束非 DSH 进程；端口占用只报告，由用户决定。

## 经验库与联网

- 本地经验：`knowledge.json`（从 `docs/ERROR-BOOK.md` 与 DSH/Electron 现场经验精选）。
- 勾选「联网补充经验」或传 `-Online` 时，尝试拉取同目录的远端 `knowledge.json`；失败自动回退本地，不阻断诊断。
- 远端地址默认指向 `TwinsEarth/Weng` 仓库的 `ci/launcher/repair/knowledge.json`。

## 报告

- 诊断/修复：`repair\reports\<时间戳>-<实例>\report.md`、`summary.txt`、`summary.json`。
- 崩溃监控：`repair\monitor\<实例>.jsonl`、`repair\monitor\crashes\<时间戳>-<实例>.md/.txt`。

报告会区分「已证实事实」「风险提醒」和「未命中关键字不等于没有崩溃」。
