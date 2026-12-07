# 脚手架+（Weng）

替代 Windows 的生产宿主：OS 本体 + DSH 运行框架 + 隔离层，三位一体。

## v1.3.5 构建说明

本仓库只保存构建配方，不复制上游源码。Windows 安装包由 GitHub Actions 生成：

- 上游：`deepseek-ai/deepseek-harness`，固定提交 `841f76d3c51966375ebed9b25512ebce4ac02079`（Electron 桌面端）。
- 补丁：`ci/patches/0001-jiaoshoujia-plus-branding.patch`（品牌与实例隔离）
  - 产品名 `脚手架+`，主程序恢复上游文件名 `DeepSeek Harness.exe`，启动器 `性能模式—启动器.exe`，安装包名 `脚手架Plus-1.3.5-win-x64-unsigned.exe`
  - 安装器按用户安装：上游自定义 `customInit` 明确拒绝全用户安装并自行驱动 multi-user 宏；应用清单为 `requestedExecutionLevel=asInvoker`，默认普通权限启动并保留 Chromium 沙箱
  - 桌面应用版本由 `extraMetadata.version` 固定为 `1.3.5`；内核版本仍沿用上游 `0.2.3-alpha.3`，避免破坏插件兼容与包集校验
  - 实例隔离：`JIAOSHOUJIA_INSTANCE_ID` → `%APPDATA%\@Weng-ai\dsh-desktop\instances\<id>`；默认 `DSH_HOME` 为 `%APPDATA%\@Weng-ai\dsh-desktop\dsh-home`
  - 堆参数：`JIAOSHOUJIA_HEAP_GB`（1–512）注入主进程 `--max-old-space-size`，Host 进程单独注入；超过 16 GiB 标记独立 Worker，启动前探测真实 `heap_size_limit` 并按可用物理内存告警
  - 管理员清单：应用 `requestedExecutionLevel = asInvoker`；安装器保持按用户安装，随包附带 `性能模式—启动器.exe`
- 补丁：`ci/patches/0002-v1.2.3-naming.patch`（版本号、exe 名、安装包名、NSIS 显示名）
- 补丁：`ci/patches/0003-bundled-fang-plugin.patch`（首启把随包 Fang 插件装入 desktop profile，并注册 `@twinsearth/fang-dsh-plugin` bundle）
- 启动器：`ci/launcher/JiaoshoujiaLauncher.cs`，CI 用系统 `csc.exe` 编译为 `性能模式—启动器.exe`，负责实例列表、堆/档案设置、三态模式切换与启动。v1.3.5 使用 design01 紫曜紧凑布局：窗口固定 800×600、不可缩放；以 1200×800 设计稿按比例缩放，侧栏、实例列表与操作区保持三栏结构，启动按钮与模式卡按比例收紧；切换模式后由插件在当前进程应用目标模式，启动器不再强制重启主程序。
- 随包插件：`ci/fang-plugin.tgz` 与 `ci/fang-web-entry.tgz` 在打包时解压到 `apps/desktop/`，由 electron-builder 复制到 `resources/`，首启安装到实例 profile；右下角三态按钮（休眠/标准/性能）由此提供。
- 打包环境：`ci/env.windows`（更新源为占位，未签名构建不携带更新 feed）。

工作流：`.github/workflows/build-windows.yml`，手动 `workflow_dispatch` 或推送 `ci/**` 触发。产物在 Actions 的 `脚手架Plus-1.3.5-win-x64-unsigned` artifact 中。
macOS Apple Silicon DMG 由 `.github/workflows/build-macos.yml` 手动触发，产物为 `脚手架Plus-1.3.5-mac-arm64-unsigned.dmg`。macOS 工作流会在打包前用 `pnpm --filter @deepseek-ai/dsh-cua-macos run build:native` 生成 `DSH Computer Use.app` helper，并在打包后校验它进入 `app.asar.unpacked`，避免「自动电脑操作」因缺少 native helper 而报 `cuaAccess` 不可用。

## 边界

- 仅构建未签名安装包；代码签名证书与真实更新源不在仓库内。
- 发布由维护者按版本创建 GitHub Release，并上传 Actions 产物与 SHA-256。
- 安装包会随包携带 Fang 插件并在首启挂载；若用户 profile 已有更高版本的同名插件，首启安装会按随包版本覆盖该目录。


