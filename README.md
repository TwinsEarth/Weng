# 脚手架+（Weng）

<p align="center">
  <a href="https://github.com/TwinsEarth/Weng/actions/workflows/build-windows.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/TwinsEarth/Weng/build-windows.yml?branch=main&amp;label=CI&amp;style=flat-square"></a>
  <a href="https://github.com/TwinsEarth/Weng/releases/latest"><img alt="Version" src="https://img.shields.io/github/v/release/TwinsEarth/Weng?label=version&amp;style=flat-square"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="Powered By DSH" src="https://img.shields.io/badge/Powered%20By-DSH-4B32C3?style=flat-square"></a>
</p>

替代 Windows / macOS 的生产宿主：OS 本体 + DSH 运行框架 + 隔离层，三位一体。

## v1.5.1 构建说明

本仓库只保存构建配方，不复制上游源码。版本、堆范围、归档范围与上游提交统一由 `ci/release.json` 提供；工作流和补丁从这里取值，不再各自写死。

- 上游：`deepseek-ai/deepseek-harness`，固定提交 `841f76d3c51966375ebed9b25512ebce4ac02079`（Electron 桌面端），内核 `0.2.3-alpha.3`。
- 版本身份：桌面 `1.5.1`；随包瓮城插件 `@twinsearth/fang-dsh-plugin@3.13.5`（npm 原包，不改造版本号或源码）。
- 模式控制：三态 helper 由客户端独立携带（二进制在 `ci/client-mode/native/`，源码在 `ci/helper-src/`），构建后进入 `resources/client-mode/native/`；不再从 `fang-plugin/native/` 读取，也不向插件目录写入 helper。
- 补丁：`ci/patches/0001-jiaoshoujia-plus-branding.patch`（品牌与实例隔离）
  - 产品名 `脚手架+`，主程序 `DeepSeek Harness.exe`，启动器 `性能模式—启动器.exe`，安装包 `脚手架Plus-1.5.1-win-x64-unsigned.exe`
  - 应用清单 `requestedExecutionLevel=asInvoker`，默认普通权限启动并保留 Chromium 沙箱；安装器按用户安装
  - 实例隔离：`JIAOSHOUJIA_INSTANCE_ID` → `%APPDATA%\@Weng-ai\dsh-desktop\instances\<id>`；默认 `DSH_HOME` 为 `%APPDATA%\@Weng-ai\dsh-desktop\dsh-home`。启动器配置单独存放在 `%APPDATA%\脚手架+\launcher\instances.tsv`
  - Host 堆契约：启动器 UI 与 `main.ts` / `host-process.ts` 统一为 **1–16 GiB**，启动前用随包 Node 探测真实 `heap_size_limit`；`JIAOSHOUJIA_RUNTIME_HEAP_LIMIT_GB` 被主进程和 Host 子进程消费，超出实测上限的请求不会静默生效
  - Fang 插件保持自身版本与堆策略；Weng 不再修改其 `package.json`、`FANG_VERSION` 或源码，避免把插件伪装成桌面版本。
- 补丁：`ci/patches/0002-v1.2.3-naming.patch`（版本号、exe 名、安装包名、NSIS 显示名）
- 补丁：`ci/patches/0003-bundled-fang-plugin.patch`（首启把随包 Fang 插件装入 desktop profile，并注册 bundle）
  - `installBundledFangPlugin()` 只在首次安装时把随包 Fang 插件装入 profile：成功后写 `.weng-bundled-fang.json` 一次性标记，后续启动不再覆盖、降级或回填；因此用户可在插件市场正常更新或卸载 Fang，重启不会被客户端强行装回
  - 首次安装同时写 `dsh.profile.bundles` 与 `package.json.dependencies`，版本来自随包 tgz；如果 profile 已有更高版本，只登记现有版本，不降级
  - 其余默认第三方插件使用固定版本、首窗后异步安装；离线时失败不阻塞首窗，24 小时后重试；不再使用 `@latest`
- 客户端更新：设置页的版本历史默认显示最新 3 个版本，其余版本收起，可手动展开。
- 启动器：`ci/launcher/JiaoshoujiaLauncher.cs`，CI 用系统 `csc.exe` 编译；负责实例列表、Host 堆/归档预算、三态模式切换、启动、归档/恢复、一键修复 DSH 客户端。归档预算 16–512 GiB。切换模式时若有 bridge 走 `/fang/api/dsh-mode`，无 bridge 且客户端在运行则重启主程序；UI 明确提示三态冻结需要管理员权限。
- 一键修复：`ci/launcher/repair/Repair-DshClient.ps1` 随 Windows 安装包进入 `repair/`，支持只读扫描 `Scan`、二次确认后 `Repair`、启动后 `Monitor`。所有改动先进入 `repair\recycle\<timestamp>` 或生成 `.bak-repair-<timestamp>`；客户端运行中拒绝清理单例锁、桥接文件、GPU/Code Cache，不自动删除 sessions、凭据、profiles、插件，也不自动结束进程。`knowledge.json` 内置 15 条崩溃经验，联网补充失败时回退本地经验。
- 归档：`ci/archive/archive-instance.ps1` 随 Windows 安装包进入 `archive/`。归档 `DSH_HOME` 为 `.tar.zst`（无 zstd 时降级 `.tar.gz`），生成 `.manifest.json` 与 `.files.txt`；manifest 含逐文件 SHA-256。恢复先校验归档哈希、预检归档条目（绝对路径 / `..` / 链接），解包到 staging 后逐文件校验，最后整体落位。选择“归档并清理”时源目录移入 `archive\recycle`，不直接删除。归档引擎目前只随 Windows 安装包提供。
- 随包插件：`ci/fang-plugin.tgz` 为 `@twinsearth/fang-dsh-plugin@3.13.5` 原包，`ci/fang-web-entry.tgz` 为 0.1.1；构建期只解压到 `apps/desktop/`，不修改 `package.json`、`FANG_VERSION` 或插件源码，由 electron-builder 原样复制到 `resources/`。
- 打包环境：`ci/env.windows`（更新源为占位，未签名构建不携带更新 feed）。

## 工作流与发布

- `.github/workflows/build-windows.yml`：手动 `workflow_dispatch` 或推送 `ci/**` 触发；只构建并上传 artifact（安装包、`.sha256`、`manifest.json`）。`publish` 仅在手动勾选时运行，`environment: release`，默认创建 **草稿 Release**，不自动发布。
- `.github/workflows/build-macos.yml`：手动触发；同样只构建 artifact，`publish` 需手动勾选；macOS 启动器、Info.plist、DMG 名和 artifact 名都从 `ci/release.json` 取版本。
- `.github/workflows/publish-client.yml` / `publish-windows.yml`：手动发布入口，`tag` 必填，默认不覆盖已有资产；覆盖必须显式 `allow_overwrite=true`。
- 版本门禁：`ci/version-gate.mjs` 校验桌面版本、Fang 自身 `package.json` / `FANG_VERSION`、启动器版本、macOS 启动器版本、随包 `fang-plugin.tgz` / `fang-web-entry.tgz` 的 SHA-256、发布工作流与 `release.json` 一致；Fang 版本独立，不再要求等于桌面版本。
- 产物清单：`ci/release-manifest.mjs` 生成 `*.sha256` 与 `manifest.json`（版本、提交、上游提交、随包 tgz 哈希、产物 SHA-256/大小）。

## 边界

- 仅构建未签名安装包；代码签名证书与真实更新源不在仓库内。
- 发布由维护者审阅草稿 Release 后手动发布；工作流不会自动发布或覆盖旧 Release。
- 构建配方能证明“什么被构建”，不能替代真机验收：三态挂起/恢复、Host 实际堆值、归档恢复、Fang 角色矩阵仍需在目标机器上按测试矩阵验证。
- Fang 插件仍是预构建 tgz；本仓库不复制其源码，也不在 Weng CI 中运行 Fang 全量测试。
