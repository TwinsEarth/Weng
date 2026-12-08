# 脚手架+ v1.5.0

## 修复

- 修复插件市场卸载/更新失败：随包瓮城插件改为真实的 `@twinsearth/fang-dsh-plugin@3.13.5` npm 原包，profile 不再写入不存在的 `1.4.2`。
- 客户端不再改写瓮城插件的 `package.json`、`FANG_VERSION` 或 `client.js`；插件目录保持 npm 原包内容。
- 随包插件只在首次安装时写入 profile，成功后记录 `.weng-bundled-fang.json`；后续启动不再覆盖、降级或回填，插件可在市场中正常升级或卸载。
- 三态模式 helper 改由客户端独立携带（`resources/client-mode/native/`），不再放入瓮城插件目录；插件升级或替换后，客户端三态控制仍可用。
- 设置页“客户端更新”的历史版本默认只显示最新 3 个，其余折叠，可展开查看。

## 安装包

- Windows x64：`脚手架Plus-1.5.0-win-x64-unsigned.exe`
- macOS Apple Silicon：`脚手架Plus-1.5.0-mac-arm64-unsigned.dmg`

两个平台均为未签名构建；macOS 为 arm64 DMG。

## 升级说明

- 从 v1.4.2 升级时直接覆盖安装 v1.5.0。首次启动会把 profile 中的假版本 `1.4.2` 修正为真实的 `3.13.5`，随后插件卸载/更新恢复正常。
- 如果之前手动改过 profile，首次启动仍会执行一次随包插件校准；校准完成后写入一次性标记，之后不再干预插件市场操作。
