# 本机 dsh-fleet 插件更新

在 DSH 的「团队设置 → 其他设置 → 连接与版本」点击插件版本旁的「一键更新」。该操作更新当前 DSH profile 的 dsh-fleet 插件。团队库的插件审批、成员设备的远程安装是独立功能。

按钮依次展示检查、下载和安装状态，处理中禁止重复启动。更新完成后刷新本机版本；需要重启时明确提示。网络、校验、兼容性或安装失败会显示原因并允许重试。GitHub 对未发布或无权限访问的私有 Release 都可能返回 404，页面会说明这两种可能，不把它视为已经安装成功。

当前仓库为私有，更新器尚未接入 GitHub 认证下载，一键更新暂不能访问其中的发布包。拥有仓库权限的用户可登录 GitHub 下载安装包与校验文件，核对 SHA-256 后通过 `dsh plugin --profile <p> add <安装包的绝对路径>` 安装。发布安装包不等于开放仓库访问权限。

## 更新来源与安装

来源固定为 `Prokint/dsh-fleet` 的最新稳定 GitHub Release，调用方不能指定其他仓库、包或版本。必须包含匹配版本的 `dsh-fleet-agent-X.Y.Z.tgz` 及同名 `.tgz.sha256`。更新器校验下载地址、包大小、SHA-256、包名称、版本和 DSH Bundle 声明，只安装比当前版本新的包。

安装使用宿主 PluginManager 的 `installBundle`，保留 DSH 的兼容性与安装脚本审批机制。若需要批准脚本，用户须在 DSH 插件管理中处理。宿主不提供安装管理器或本机缺少 `tar` 时会提示原因。

进度保存在当前 profile 的 `.dsh-fleet-update.json`，经过校验的安装包保留在 `.dsh-fleet-updates/`，以支持 pnpm 后续解析 `file:` 依赖。进度支持插件自身重新加载；进程中断后提示重新检查。这些文件由 Git 忽略，不包含于插件发布包。

本机接口为 `GET /api/dsh-fleet/plugin-update`（读取状态）和同源 JSON `POST`（启动检查及更新）。接口复用 DSH 的宿主访问控制，不依赖团队管理员权限；每位成员可以更新自己的本机插件。

## 发布安装包

维护者先更新 `agent-plugin/package.json` 的稳定版本，再发布与之匹配的 `fleet-agent-vX.Y.Z` Git 标签。`.github/workflows/release-agent-plugin.yml` 会核对版本、运行插件测试、打包、生成 SHA-256 校验文件并创建 GitHub Release。

包的 `files` 白名单仅包含 `src/` 和 `cordis.yml`，npm 另包含必要的包元数据。测试、独立原型、企业运行数据库、凭据和 profile 更新缓存不在发布包中。

白名单内显式排除 `__pycache__/`、`.pyc` 和 `.pyo`；这些编译缓存可能带构建机器的绝对路径。
不能依赖 `.gitignore` 阻止 npm 收录白名单里的缓存。`agent-plugin/test-package.mjs` 使用实际
`npm pack --dry-run` 验证源码仍被收录、Python 缓存被排除。

当前实现已验证真实 DSH 的按钮、检查和发布包不可访问时的结果；单元测试覆盖安装成功、重启要求、失败、校验、并发和自身重新加载。通过真实 Release 安装新版插件仍需验证，私有仓库认证下载尚未实现。
