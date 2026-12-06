# 脚手架+（Weng）

替代 Windows 的生产宿主：OS 本体 + DSH 运行框架 + 隔离层，三位一体。

## v1.1.1 构建说明

本仓库只保存构建配方，不复制上游源码。Windows 安装包由 GitHub Actions 生成：

- 上游：`deepseek-ai/deepseek-harness`，固定提交 `841f76d3c51966375ebed9b25512ebce4ac02079`（Electron 桌面端）。
- 补丁：`ci/patches/0001-jiaoshoujia-plus-branding.patch`
  - 产品名 `脚手架+`（主程序 `脚手架+.exe`，启动器 `性能模式—启动器.exe`）、产品版本 `1.1.1`、安装包名 `jiaoshoujia-plus-1.1.1-win-x64-unsigned.exe`
  - 安装器按用户安装：上游自定义 `customInit` 明确拒绝全用户安装并自行驱动 multi-user 宏；应用清单为 `requestedExecutionLevel=asInvoker`，默认普通权限启动并保留 Chromium 沙箱
  - 内核版本沿用上游 `0.2.3-alpha.3`：官方打包校验强制桌面版版本等于内核 `@deepseek-ai/dsh` 版本，改内核版本会破坏插件兼容与包集校验，因此产品版本只体现在安装包名与展示名上
  - 实例隔离：`JIAOSHOUJIA_INSTANCE_ID` → `%APPDATA%\@Weng-ai\dsh-desktop\instances\<id>`；默认 `DSH_HOME` 为 `%APPDATA%\@Weng-ai\dsh-desktop\dsh-home`
  - 堆参数：`JIAOSHOUJIA_HEAP_GB`（1–512）注入主进程 `--max-old-space-size`，Host 进程单独注入；超过 16 GiB 标记独立 Worker，启动前探测真实 `heap_size_limit` 并按可用物理内存告警
  - 管理员清单：应用 `requestedExecutionLevel = asInvoker`；安装器保持按用户安装，随包附带 `性能模式—启动器.exe`
- 启动器：`ci/launcher/JiaoshoujiaLauncher.cs`，CI 用系统 `csc.exe` 编译为 `性能模式—启动器.exe`，负责实例列表、堆/档案设置、三态模式切换与启动。v1.1.1 使用 design01 紫曜布局：1200×800、3:2、192 宽侧栏、三枚 158×158 正方形模式卡、680 宽实例列表、280 宽操作区，启动按钮 84 高/26px，其余按钮 44 高/16px。
- 打包环境：`ci/env.windows`（更新源为占位，未签名构建不携带更新 feed）。

工作流：`.github/workflows/build-windows.yml`，手动 `workflow_dispatch` 或推送 `ci/**` 触发。产物在 Actions 的 `jiaoshoujia-plus-1.1.1-win-x64-unsigned` artifact 中。

## 边界

- 仅构建未签名安装包；代码签名证书与真实更新源不在仓库内。
- 发布由维护者按版本创建 GitHub Release，并上传 Actions 产物与 SHA-256。
- 安装包默认不携带 Fang 插件；三态 UI 需在实例 profile 中挂载插件后才能显示。


