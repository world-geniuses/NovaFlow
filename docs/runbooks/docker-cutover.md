# Docker cutover runbook

这是把现有手工 Gateway / Control Plane 进程切到 Compose stack 的一次性 runbook。执行前先安排维护窗口，
把旧进程停掉；不要同时运行两套服务。

## Preconditions

- 已有 Docker、Compose 和 Caddy 所需域名 DNS。
- `.env` 已填好 Gateway / Control Plane secrets、`CP_PUBLIC_BASE`、`GATEWAY_PUBLIC_BASE`。
- `.env` 里的 `CUTOVER_LEGACY_ENV_FILE` 指向旧手工服务环境文件；脚本会核对三项 secrets 未变化。
- 准备好一枚已入网 Device 的 token，用于不消耗额度的 `/v1/models` smoke。
- 同时准备该 Device 对应的 Gateway 子 token；首次切换不会轮换 credentials。
- 确认源数据库路径：`--gateway-db` / `--control-plane-db`。

## Plan

```sh
npm run cutover:plan -- \
  --gateway-db /path/to/gateway.db \
  --control-plane-db /path/to/control-plane.db
```

`plan` 只做以下事情，不写生产数据：

- 校验源 SQLite 的 `integrity_check` 和核心表；
- 校验 Compose 配置和 named volume 名称；
- 校验 `.env` 中必要变量存在。

## Apply

确认维护窗口已开始、旧服务已停机后执行：

```sh
CUTOVER_SMOKE_TOKEN='<device-token>' \
npm run cutover:apply -- \
  --gateway-db /path/to/gateway.db \
  --control-plane-db /path/to/control-plane.db \
  --yes --source-stopped
```

脚本会：

1. 用 SQLite backup API 创建预切备份；
2. 把备份复制进 Compose 的 Gateway / Control Plane named volumes；
3. 校验 volume 中的核心表；
4. 构建并启动 Compose stack，等待 readiness；
5. 通过新 HTTPS 和旧 HTTP 入口做 Device smoke；
6. 在新数据上跑 backup 和 restore verification；
7. 在 `docs/cutover/<timestamp>.md` 写报告、备份路径和回滚步骤。

如果 apply 在启动后因公网证书或瞬时网络问题失败，不要重新 apply。先修复外部条件，再运行：

```sh
npm run cutover:resume -- --report <report.md>
```

`resume` 只重跑 smoke、backup 和 restore verification，不会再次覆盖 volumes。

## Manual checks

技术检查完成后，必须人工确认：

- 在已入网 Device 的 DSH 中打开「团队设置」页；
- 查看接入状态、额度和用量卡片；
- 若身份有权限，确认成员、密钥、渠道、价格表和策略分支正常。

确认后不要再运行 apply（那会再次覆盖 volume），只更新报告：

```sh
npm run cutover:finalize -- --report docs/cutover/<timestamp>.md --yes
```

技术步骤完成但人工未确认时报告会标为 `manual-pending`；`finalize` 只更新报告，不再次复制数据库。

## Rollback

1. `docker compose down`
2. 用原环境变量和原数据库路径重新启动旧的手工进程
3. 如果 volume 数据被改动，使用报告中的 backup 目录恢复对应数据库

回滚只恢复应用进程；数据库回退必须显式使用报告内的 cutover backup，不能把应用 rollback 当作数据恢复。
