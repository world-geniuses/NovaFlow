# dsh-fleet

团队 DSH 的接入与计量系统：**团队 LLM 网关 + 控制面 + 客户端插件**。

每一台装了插件的 DSH 都是同一种客户端。NovaFlow 账号决定 Enroll 后属于哪个 Member，页面与管理操作的权限由 Member 的 Role 决定。普通 Member 可以查看个人用量、当前设备和团队插件库；团队全局用量与管理操作按 Permission 显示。修改 Role 后由后续同步更新权限，无需重新入网。

不做「一个 DSH 上跑多租户」：DSH 的隔离是协作式的，agent 一条 shell 就能越界。所以模型是**每个成员一台自己的 DSH + 一个团队控制面**；工作区共享不在范围内。

## 系统组成

```
[成员机器]  DSH 宿主 + Agent Plugin
     |  Enroll / 轮询策略 / 上报旁证
     v
[服务器]    Control Plane  --管理面 /api/*-->  Gateway  -->  上游 LLM
                  |                              |
            control-plane.db                gateway.db
```

| 组件 | 位置 | 职责 |
|---|---|---|
| **Gateway** | `gateway/` | OpenAI 兼容推理面、令牌白名单、渠道路由、分时计价、每请求计量、上游余额。真实上游 key 只存在这里 |
| **Control Plane** | `control-plane/` | 成员开通、策略与权限、NovaFlow 账号入网、额度、对账、团队插件库 |
| **Agent Plugin** | `agent-plugin/` | 入网、把网关写进 DSH profile、提供顶层「团队设置」页；另含 `fleet-agent` CLI |
| **Caddy**（生产） | `deploy/` | 终止 HTTPS，把两个 hostname 分别指向 Control Plane 与 Gateway |

自研网关的选型理由与必须继承的行为见 [gateway/DESIGN.md](gateway/DESIGN.md)。new-api 已不在运行链路里；迁移工具不包含旧数据库或账号。

## 核心概念

完整词汇表见 [CONTEXT.md](CONTEXT.md)，这里是使用时会遇到的部分：

- **Member**：团队里的一个人，拥有一个 **Role**，可以有多台 **Device**。
- **Role**（界面叫「权限组」）：一组 **Permission** 的命名集合。成员能做什么只由 Role 决定。
- **Device**：一台运行 DSH 并装了插件的实例（按 profile 区分）。
- **NovaFlow 账号**：Device 入网时使用的账号。账号的团队归属决定它属于哪个 Control Plane；账号在团队里的角色决定新建 Member 是管理员还是普通成员。
- **Enroll**：Device 用 NovaFlow 账号向 Control Plane 换取设备身份与网关子 token 的过程。Join Key 只作为旧安装的迁移兼容路径保留，新客户端不再签发或使用。
- **Quota**：Gateway 账号上的额度，是唯一的硬闸门；没有「预算」这个概念。

## 目录结构

```
gateway/                自研 LLM 网关
  src/server.mjs          推理面 + 管理面入口
  src/admission.mjs       准入：令牌 → 白名单 → 额度 → 渠道
  src/pricing.mjs         分时计价表达式引擎
  src/metering.mjs        算钱、扣额度、写计量日志
  src/relay.mjs           上游转发：SSE 字节原样透传 + 截获 usage
  src/admin-api.mjs       给 Control Plane 用的管理面
  live-check.mjs          对真实上游跑一次（会花额度，不进回归套件）
control-plane/          控制面：成员 / 策略 / 编排 / 对账
  src/server.mjs          HTTP API + 开通编排
  src/store.mjs           SQLite 存储 + 策略映射 + configVersion
  src/join-key-lifecycle.mjs  Join Key 四种动作与 Enroll 的统一入口
  src/gateway-client.mjs  网关管理面客户端
  src/plugin-releases.mjs  团队插件库：权限、内容寻址、审批、下载与删除
agent-plugin/           DSH 插件 + CLI
  src/dsh-plugin.mjs      宿主插件：provider 下发、凭据写入、团队设置路由
  src/provider-application.mjs  Provider 应用与撤回：目录回退、凭据与完成记录
  src/dsh-apply.mjs       provider 的纯文本变换（可单测）
  src/client/index.js     前端页面与 Member 团队状态 module（无构建，classic script）
  src/cli.mjs             fleet-agent enroll|status|report|unenroll
test/                   测试入口与共用夹具（见 test/README.md）
docs/                   ADR、runbook、agent 约定
scripts/                部署、备份、恢复验证、告警、cutover
deploy/                 Dockerfile 与 Caddyfile
```

## 快速开始（本地）

需要 Node 22.19 或更高（`node:sqlite` 是内置模块，仓库没有第三方运行依赖）。

```sh
# 1) 自研网关（数据面 + 管理面，默认 127.0.0.1:3420）
GATEWAY_ADMIN_TOKEN=lab-gateway-token node gateway/src/server.mjs

# 2) 控制面（默认 127.0.0.1:3400）
CP_ADMIN_TOKEN=lab-admin-token CP_SECRET=lab-cp-secret GATEWAY_BASE=http://127.0.0.1:3420 GATEWAY_ADMIN_TOKEN=lab-gateway-token node control-plane/src/server.mjs

# 3) 设备用 NovaFlow 账号入网（账号必须已加入团队）
node agent-plugin/src/cli.mjs enroll --account <NovaFlow 账号> --password <密码> --cp http://127.0.0.1:3400 --label example-device
node agent-plugin/src/cli.mjs status --probe
```

没有真实上游 key 时，可以用假上游做实验：`npm run test:mock`（127.0.0.1:3320），然后在网关里建一个指向它的渠道。`npm test` 不需要它常驻 —— e2e 会自己拉起一个。

首次启动时 Control Plane 默认创建本安装独有的 `admin` 成员；新的账号入网会按 NovaFlow 团队角色自动建立 Member：团队 owner 得到管理员权限，普通成员得到成员权限。Join Key 仅保留给旧安装迁移，新部署不需要也不应再签发。没有预置的企业成员、设备、渠道、价格或用量；初始管理员额度为 0。配置上游渠道、模型价格并发放额度后，才能调用模型。本地命令中的 `lab-*` 仅用于本机实验，生产环境需生成自己的随机管理令牌和 `CP_SECRET`。

## 接入流程

1. 管理员在 NovaFlow 账号页开通团队并邀请成员；成员接受后即属于该团队。
2. 成员在插件「团队设置 → 接入团队网关」输入 NovaFlow 账号、密码和控制面地址（等价于 `fleet-agent enroll --account ... --password ... --cp ...`）。
3. Enroll 时 Control Plane 调用 NovaFlow Account 的 `/internal/introspect` 校验账号与团队归属，在 Gateway 上为该 Device 建子 token 并取回明文 key，连同设备令牌、策略、身份权限一起返回。
4. 插件把 provider 写进 `<profile>/cordis.patch.yml`，把子 token 交给 DSH 的 `credentials` 服务（ref 名带 profile 维度），之后每 60 秒同步一次策略与模型目录。

### 账号入网与旧 Join Key

- Control Plane 用 `NOVAFLOW_ACCOUNT_BASE` + `NOVAFLOW_INTERNAL_TOKEN` 调用 `/internal/introspect`。
- `NOVAFLOW_TEAM_ID` 可把安装绑定到一个团队；留空时首次入网的账号会绑定该安装，后续账号必须属于同一团队。
- 团队 `owner` 首次入网自动成为管理员；普通成员自动成为成员。管理员之后仍可调整权限组。
- 旧 Join Key 路由仍保留用于迁移，但插件和新建流程不再展示或签发；完全移除前请先把现有设备重新用账号入网。

**Gateway 吊销未完成**时：本地 Join Key 与 Device 已经失效，接口返回 HTTP 202、`pending: true`，清单里 `pending_action` 标出待完成动作；此时**禁止恢复、换发和 Enroll**。Control Plane 每 5 秒自动重试，进度存在 `join_key_revocations` 表，进程重启后继续。只有 Gateway 确认旧 token 已失效，才写入完成审计并清除待处理状态。

凭据不变量：吊销只在 Gateway 确认旧 token 已失效后才报告完成 —— 删完已知 token 会再核对一轮，只要又出现新的团队 token（例如超时请求迟到落地）就继续收，不报完成。重新 Enroll 只复用「本 Member 仍有未吊销 Device 在引用」的同名 token；没人认领的同名 token 会先被收掉，再建新的。

两条守卫在服务端生效（不靠界面兜）：不能对自己那把密钥动手，以及至少要留一个「active 且拥有有效 Join Key」的管理员。

### 团队插件库

`control-plane/src/plugin-releases.mjs` 集中管理列表、上传、审批、下载和删除。HTTP 路由负责解析身份与传输；普通 Member 可以上传，审批需要 `plugins:approve`，待审／驳回包只对上传者和审批者可见。现有空版本上传、重复审批与历史包下载保持兼容；逐 Device 部署和安装同意仍遵循 ADR-0005，是后续独立功能。

包按原始字节摘要寻址，同内容多次上传共享文件。上传先保存完整包，再将记录与成功审计一起提交；审批与删除同样将记录变更和成功审计放在一个事务中。删除记录提交后，仅清理已无引用的文件；清理失败记录日志，仍如实返回记录已删除。失败或中断可能留下无引用包文件，维护清理前应核对引用并保留所需备份。历史摘要修复继续使用 [现有维护流程](docs/runbooks/plugin-hash-repair.md)。

## CLI

```sh
fleet-agent enroll --account <NovaFlow 账号> --password <密码> --cp <控制面地址> [--label <设备名>] [--profile <profile>]
fleet-agent enroll --token <NovaFlow access token> --cp <控制面地址> [--label <设备名>]
fleet-agent status [--probe]      # 拉配置并显示额度；--probe 会真发一次最小请求
fleet-agent report --session s-1 --model deepseek-flash
fleet-agent unenroll [--profile <profile>]   # 撤掉 profile 的 provider 并删除本机入网凭据
```

设备 ID 跟随本机安装：重新入网、更换 Member、切换 profile 或解绑后再次入网，都复用同一个 ID。历史用量继续归属当时的 Member，不随设备迁移。CLI 与插件共用 `DSH_FLEET_HOME`（默认 `~/.dsh-fleet`）中的 `device-identity.json`；该私有文件独立于入网凭据，解绑时保留，备份时应一起保存，不能复制给另一台设备。

升级后首次入网会凭本机原设备令牌接续旧记录。新客户端为每台 Device 签发独立的 Gateway token，换 Member 前先收回旧凭据；Gateway 吊销失败时不迁移，修复连接后重新入网即可重试。旧版本曾让同名设备共享 Gateway token，接续时会一并吊销引用该 token 的旧记录，它们需要重新入网。无法可靠识别的历史重复设备不会仅凭名称自动合并；未升级客户端仍沿用旧入网行为。见 [设备身份决策](docs/adr/0006-device-identity-survives-member-rebinding.md)。

`unenroll` **不会**删除 DSH 里的凭据 ref（它只提醒你去设置页删）；插件页面上的「取消绑定」会同时尝试清理 provider 与本 profile 的凭据 ref。

## 生产部署（Docker Compose）

```sh
cp .env.example .env
# 至少填：GATEWAY_ADMIN_TOKEN / CP_ADMIN_TOKEN / CP_SECRET / CP_PUBLIC_BASE / GATEWAY_PUBLIC_BASE
# 分别运行三次，把每次结果填入对应密钥项（不要复用）
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose config
docker compose up -d --build
docker compose ps
```

`.env` 里的关键项：

| 变量 | 用途 |
|---|---|
| `GATEWAY_ADMIN_TOKEN` | Gateway 管理令牌，机器对机器 |
| `CP_ADMIN_TOKEN` | Control Plane root 令牌，给脚本/运维用 |
| `CP_SECRET` | 派生新建成员的初始网关密码；控制面不落库，改密后以 Gateway 的哈希为准 |
| `CP_PUBLIC_BASE` | 控制面公网地址；旧 Join Key 仍会把它编进密钥，新账号入网由客户端直接填写 |
| `GATEWAY_PUBLIC_BASE` | 下发给 Device 的网关地址（`/v1` 由控制面拼） |
| `CP_BOOTSTRAP_ADMIN` | 默认 `true`；设为 `false` 时不自动创建管理员、Join Key 或 Gateway 账号 |
| `CP_ADMIN_INITIAL_USD` | 初始管理员的起步额度，默认 0 |
| `NOVAFLOW_ACCOUNT_BASE` | 可选；NovaFlow Account 地址，启用后成员、积分和设备 token 以它为准 |
| `NOVAFLOW_INTERNAL_TOKEN` | 可选；调用 NovaFlow Account `/internal/*` 的机器令牌 |
| `NOVAFLOW_TEAM_ID` | 可选；把本安装绑定到一个 NovaFlow 团队。留空时首次账号入网自动绑定 |
| `NOVAFLOW_POINTS_PER_USD` | 可选；USD 额度换算积分的比例，默认 700 |
| `CADDY_*_PORT` | 公网与迁移期旧端口 |

启用 NovaFlow Account 后，Control Plane 仍保留角色、设备和插件库；成员账号、团队归属、积分和设备 token 改由 NovaFlow Account 管理。Gateway 继续负责渠道路由、重试和本地日志，但计费改为调用 NovaFlow Account 的 `/internal/authorize`、`/internal/settle`、`/internal/release`。`NOVAFLOW_ACCOUNT_BASE` 必须填容器可达地址，且 `/internal/*` 只能在内网或本机访问，不要暴露到公网。

Caddy 让两个 hostname 分工：Control Plane 暴露完整 `/api/*`（插件要调管理路由），Gateway 只暴露 `/v1/*` 与 `/health`，管理面不经过公网。迁移期旧端口 3400 / 3420 仍由 Caddy 提供相同路由（见 [ADR 0003](docs/adr/0003-public-entry-and-gateway-base-split.md)）。

数据都在 named volume 里：`gateway-data`、`control-plane-data`、`caddy-data`、`caddy-config`、`backups`。容器日志按 50 MB × 5 轮转，两个 Node 服务都有 `/health` healthcheck 与 `unless-stopped` 重启策略。

源码仓库不携带运行数据库、旧备份、上传的插件包或任何企业凭据。每家企业使用独立 `.env` 和数据卷。内置权限组、默认模型策略与计量选项是系统定义，不包含测试业务数据。需要保持零用户的空安装时，将 `CP_BOOTSTRAP_ADMIN=false`；准备开通时改回 `true` 并重新创建 Control Plane 容器。新部署直接用 NovaFlow 团队 owner 账号入网即可获得管理员权限，不再需要初始 Join Key。

### 备份、恢复验证与告警

```sh
# 手工备份（每天 04:10 Asia/Shanghai 也会自动跑，保留最近 7 份）
docker compose run --rm backup node scripts/backup.mjs
# 手工恢复验证（每周日 04:40 自动跑）
docker compose run --rm restore-verify node scripts/restore-verify.mjs
```

备份走 SQLite backup API，逐个执行 `PRAGMA integrity_check`；恢复验证把最新备份还原到临时目录，检查两端的核心表存在且可读，只挂载 `backups` volume，不碰生产库。readiness 连续失败或磁盘水位超阈值时，`alert-monitor` 先写本地日志再发 `ALERT_WEBHOOK_URL`，webhook 失败不会丢本地记录。

### 部署与回滚

```sh
npm run deploy -- --revision main --yes
npm run rollback -- --yes
```

部署要求工作区干净，会先做预升级一致性备份，然后 checkout → build → up -d → 等 readiness。build、配置、备份、迁移或 readiness 任一失败都不会把坏版本留在线上，readiness 失败会自动尝试回滚到上一版本。状态记在未入库的 `.dsh-fleet-deploy.json`。Linux 缺 Docker 可加 `--install-docker`；macOS / Windows 需先装并启动 Docker Desktop。

首次从旧栈切到 Docker 用：

```sh
npm run cutover:plan     # 只读预检
npm run cutover:apply
npm run cutover:resume   # 中断后继续
npm run cutover:finalize
```

按 [docs/runbooks/docker-cutover.md](docs/runbooks/docker-cutover.md) 执行；报告会区分 `manual-pending`（还需人工确认「团队设置」页）和 `complete`。

## 三种模型策略

| modelMode | Gateway 侧效果 | 成员体验 |
|---|---|---|
| `locked` | 子 token 只放一个模型 | 界面无法切换 |
| `allowlist` | 子 token 放多个模型 | 集合内自由切换 |
| `free` | 不设模型限制 | 随便选（仍走网关计量） |

新库只创建 `default` 策略（free，不预设模型）。企业按自己的渠道创建 allowlist 或 locked 策略；已有安装的策略保持原样。策略变了会改 `configVersion`，插件下一轮轮询（≤60 秒）或手动「立即同步」就生效。

## 权限模型

权限点（`store.mjs` 的 `PERMISSIONS`）：`view`、`audit:read`、`pricing:write`、`channels:write`、`members:write`、`keys:write`、`plugins:approve`。

内置权限组：成员（无权限）、只读（view + audit:read）、运维（view + 改价 + 渠道 + 成员）、管理员（全部）。管理员组恒等于全部权限点，每次启动都会把新权限点补进去。

管理面认两种凭据：

| 凭据 | 谁在用 | 身份 | 权限 |
|---|---|---|---|
| root `CP_ADMIN_TOKEN` | 脚本 / 运维 | 无（记为 root） | 全权，但「至少一个管理员」这类全局守卫照常生效 |
| **设备令牌** | 插件替浏览器转发时用的就是它 | 该设备所属 Member | 实时按 Member 的 Role 解析 |

DSH 插件浏览器永远拿不到管理令牌：页面读 `/api/dsh-fleet/admin/team`、写 `/api/dsh-fleet/admin/action`，都由 DSH 宿主进程转发给 Control Plane。读的粒度与写的粒度分开（如权限组清单、成员列表只要 view），认不出的管理路由一律按最敏感的 `keys:write` 拒绝。

## 独立网关管理后台

打开 Control Plane 地址下的 `/admin/`（例如 `https://cp.example.com/admin/`），不需要运行 DSH。提供概览、渠道增删改与启停、厂商选模、模型计价试算和 UTC 24 小时曲线、成员创建与初始额度、权限组管理、模型策略编辑与立即同步、Join Key 签发／查看／复制／停用／恢复／重建／删除、团队用量汇总与成员筛选、上游余额、设备回连和用量对账、团队插件库上传／审批／下载／删除，以及管理审计。页面沿用插件的 Satoshi 字体与云白／石墨主题，主题偏好只保存在当前浏览器。

登录使用现有 Member 的网关账号与密码，网关地址就是当前网站地址；成员须有 `view` 权限。Join Key 仅用于 DSH 入网，不再作为网页登录凭据。Gateway 在内部管理接口校验已有 scrypt 密码哈希，Control Plane 核对账号对应的 Member 后创建 8 小时有效的 HttpOnly、SameSite=Strict 会话 Cookie；公网登录必须使用 HTTPS。网页登录不创建 Device、不签发推理令牌，也不接受 `CP_ADMIN_TOKEN`。每次请求按 Member 当前 Role 重新判断 Permission，Member 停用或失去看板权限时会话失效。写操作继续校验同源 Origin 和 CSRF，原有脚本／插件 Bearer 调用保持兼容。

顶部「修改密码」要求当前密码，新密码为 12–128 个字符。具有 `keys:write` 权限的管理员可在「成员与额度 → 登录密码」重置成员密码，修改或重置后该 Member 的全部网页会话失效。密码不会出现在响应或审计中，Gateway 只保存随机盐的 scrypt 哈希。现有自动创建账号的派生密码仍然有效，可用 root Bearer 向 `POST /api/admin/employees/:id/password` 提交 `{ "password": "新密码" }` 设置首次网页登录密码；不会影响 DSH 入网密钥或设备推理令牌。

会话保存在 Control Plane 单进程内存，服务重启后需重新登录。后台由现有 Control Plane 镜像直接提供，无额外服务或前端构建依赖；Gateway 管理接口和管理令牌仍留在内部网络。渠道密钥不回显，新增或更换密钥的管理响应与审计不会返回其明文。浏览器不在本地存储中保存登录密码或会话凭据。创建成员时仅当场展示初始账号密码，关闭即清除；可继续签发其入网密钥。修改成员权限组（含创建时指定非默认分组）需要 `keys:write`，内置权限与自降级守卫仍在服务端执行。Gateway 暂不可用时，成员和密钥列表仍可读取，额度显示未知，吊销未完成会显示等待重试。

厂商预设从插件读取的同一份 DSH 模型目录导出为静态快照，页面标出目录日期和不兼容的协议／地址。更新 DSH 目录后运行 `node scripts/export-admin-catalog.mjs [DSH安装目录/bin.js]`，随下一次发布更新；云端不需要 DSH 或模型 SDK。后台不包含个人用量、个人模型配置、我的设备、本机插件更新和个人外观设置。公告待办、远程安装等在插件中尚未接入的占位功能不属于此次迁移。


## 插件在 DSH 宿主里怎么落地

团队设置正在试接新版九页导航：团队概览、个人用量、团队用量、成员与设备、团队协作、团队库、模型网关、外观管理和其他设置。实际插件使用宿主接口中的真实数据；独立设计原型仍位于 `agent-plugin/prototype/`。外观管理提供导航排序、默认打开页、跟随 DSH／云白（默认浅色）／石墨（默认深色）／清柠／海港／暖纸主题和侧栏折叠；偏好按当前 Member 保存在本浏览器。公告待办、远程安装、跨设备偏好同步和自配模型上报尚未实现。试接范围与限制见 [设计草案](docs/design/admin-first-setup.md#实际插件试接)。

1. **provider 配置**写在 `<profile>/cordis.patch.yml`，合并进已存在的 `- id: llm-pi-ai` 条目的 `config.providers.dshfleet`，字段为 `apiKeyEnv` / `baseURL` / `models`。不能新加同 id 的顶层条目，只能就地合并。
2. **密钥不写在这里**，而是通过 `apiKeyEnv: REF` 引用 `$DSH_HOME/.credentials.yaml`。写入由 DSH 的 `credentials` 服务负责（`set(ref, value)` / `unset(ref)`）。ref 名带上 profile 维度，因为凭据文件是整个 DSH_HOME 共享的，不区分就会让同机两个 profile 互相覆写。
3. **插件挂载**由 `agent-plugin/cordis.yml` 声明，`package.json` 的 `dsh.bundle.patch` 指向它；安装用 `dsh plugin --profile <p> add link:<目录>`。

Provider 应用与撤回由 `provider-application.mjs` 集中管理。安装级 `config.json` 的 `configVersion` 表示已收到的配置；只有 profile 的 Provider 与凭据都写入成功，才确认 `appliedVersion`。旧安装级 `appliedVersion` 仅作为收到配置的兼容提示，不能证明已应用；CLI 获取配置也不会确认应用成功。团队页面分别显示已应用版本与待应用配置，入网成功但应用失败时保留入网状态并在下轮重试。

团队页面的 Member 状态、Permission、团队快照、写操作进度与临时 Join Key 交付由 `createMemberTeamState` 集中协调。页面观察到身份或权限变化后清理旧状态，较早请求不能覆盖新结果；写入成功与刷新失败分别提示。Member 已创建但密钥签发失败时只重试签发，响应丢失先读取实际状态，不自动重做额度发放或密钥重建。临时密钥交付只留在页面内存中，可跨页面导航，关闭、身份失效或刷新页面后清除。既有 HTTP 合约、轮询周期及 Control Plane 鉴权保持不变，详见 [Member 团队状态设计](docs/design/member-team-state-module.md)。

每个 profile 的 `.dsh-fleet-provider.json` 保存上次成功获取的模型目录和应用结果，不保存明文凭据。目录不可达时按当前策略过滤这份目录，自由策略保留目录中的模型；没有可用历史目录时保持待应用，真实空目录则正常应用。缓存按 Control Plane、Device 凭据与 Gateway 地址隔离；换 Member、轮换凭据或换 Gateway 地址后重新获取。主动解绑、吊销清理与 CLI 撤回都会清理当前 profile 的缓存。这里的“已应用”表示 Provider 与凭据完成落地，不代表已执行推理请求验证。

「其他设置 → 连接与版本」的插件版本旁提供「一键更新」，检查本项目 GitHub Release 的稳定安装包，校验后交给 DSH 原生 PluginManager 安装。进度、失败和需要重启分别显示。当前仓库为私有，更新器尚未接入 GitHub 认证下载，因此一键更新会提示发布包不可访问并保留当前版本；有仓库权限的用户可下载 Release 后手动安装。发布格式与维护流程见 [插件更新](docs/plugin-updates.md)。

宿主插件注册的只读路由：`/api/dsh-fleet/status`、`/probe`、`/admin/summary`、`/admin/team`、`/vendors`、`/plugins`、`/plugin-file`，以及 `/assets/` 下白名单字体和图片。写路由：`/join`、`/unbind`、`/admin/action`、`/plugin-upload`、`/plugin-review`、`/plugin-delete`；`/plugin-update` 提供 GET 状态与 POST 本机更新。浏览器侧不拼控制面路径，团队写操作仍由 Control Plane 检查 Permission。

相关环境变量（都设在运行插件的 DSH 进程上）：

| 变量 | 用途 |
|---|---|
| `DSH_FLEET_HOME` | 入网凭据目录，默认 `~/.dsh-fleet` |
| `DSH_FLEET_PROFILE_DIR` | 显式指定下发的 profile；默认从装在 profile 里的本插件反推 |
| `DSH_FLEET_CP` / `DSH_FLEET_ADMIN_TOKEN` | 未入网时的管理端兜底（入网后优先用设备令牌） |
| `DSH_FLEET_PI_AI` | 显式指定 DSH 模型目录入口，用于「新增上游」的厂商预设 |

「团队设置」页每 30 秒轮询一次数据；图表（面积趋势、模型分布、用量排行、额度环、24 小时价格曲线）全部是手写 SVG，零构建、零图表依赖，数据都来自真实接口。Gateway 不可达时，缺的是额度与渠道等网关数据，成员与密钥状态仍然可见。

## API 一览

### 网关后台更新

后台「网关更新」每 30 分钟检测 GitHub 的网关发布，具有 `system:update` 权限的管理员可手动检测并确认更新。确认后自动拉取固定提交，调用同一个部署 CLI 完成预升级备份、构建、启动检查和失败回滚；更新期间可能短暂中断，Control Plane 重启后需要重新登录。部署锁阻止并发部署，重启后中断的任务必须重新检测，不会自动续跑。

主分支 CI 的测试与容器构建通过后，仅当 `gateway/`、`control-plane/`、`scripts/`、`deploy/`、`compose.yaml` 或根 `package.json` 改动时，发布 `fleet-gateway-时间-提交` 标记。插件 `fleet-agent-*` 的 GitHub Release 与网关标记独立：仅插件改动不提示网关更新；网关有新业务版本时，升级插件不会消除网关提示。插件声明 `dshFleet.minGatewayProtocol`，Control Plane 返回 `x-fleet-protocol`；仅不兼容的接口变更才提高协议号，插件要求更高协议时明确提示升级网关。旧服务缺少此响应头按协议 1 兼容。

浏览器更新需要额外的 Linux 宿主 Node 服务；原有跨平台 CLI 仍可在 macOS / Windows 使用。私有仓库使用**仅本仓库只读**的 GitHub Deploy Key，密钥留在宿主。使用 GitHub 官方公钥固定 SSH 主机身份，配置 `GIT_SSH_COMMAND` 指定密钥及 `UserKnownHostsFile`（`ssh.github.com:443`）。不要把个人 GitHub 令牌或 Docker socket 放进 Control Plane。

安装时根据实际目录、用户与 Node 路径修改 `deploy/gateway-updater.service`，由 systemd 加载宿主 `.env` 并运行 `deploy/gateway-updater-launch.mjs`。宿主与容器使用相同 UID（默认 node 为 1000），在 `.env` 配置：

```dotenv
FLEET_UPDATE_HOME=/home/your-user/.local/state/dsh-fleet-update
FLEET_UPDATE_IPC_DIR=/home/your-user/.local/state/dsh-fleet-update/ipc
CP_UPDATE_SOCKET=/run/dsh-fleet-updater/control.sock
GIT_SSH_COMMAND="/usr/bin/ssh -i /home/your-user/.ssh/fleet-update -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/home/your-user/.ssh/fleet-update-known-hosts"
```

启用宿主服务后重新部署 Compose，使 Control Plane 挂载只读 IPC 目录。服务使用权限为 0600 的 Unix socket 和 `CP_ADMIN_TOKEN` 认证；浏览器仍使用账号密码、CSRF 和实时成员权限。未安装服务的后台显示「未启用」，不会执行更新。服务更新成功后由 systemd 重启加载新的已部署源码。

### Control Plane 管理端（Authorization: Bearer root 或设备令牌）

| 路径 | 作用 |
|---|---|
| `GET/POST /api/admin/policies`、`PATCH /api/admin/policies/:id` | 策略 CRUD |
| `GET/POST /api/admin/employees` | 成员列表 / 开通 |
| `GET /api/admin/employees/:id` | 详情（策略、设备、configVersion） |
| `PATCH /api/admin/employees/:id/policy` | 换策略 |
| `PATCH /api/admin/employees/:id/role` | 换权限组 |
| `POST /api/admin/employees/:id/quota` | 加额度 |
| `POST /api/admin/reconcile` | 立刻把策略推到网关侧各 token |
| `GET/POST /api/admin/roles`、`PATCH/DELETE /api/admin/roles/:id` | 权限组 CRUD |
| `GET/POST /api/admin/join/keys` | 密钥清单 / 签发 |
| `POST /api/admin/join/keys/:id/deactivate`、`/reactivate`、`/reissue` | 停用 / 恢复 / 重建 |
| `DELETE /api/admin/join/keys/:id` | 删除 |
| `GET /api/admin/models`、`/models/curve`、`/models/preview`、`PUT /api/admin/models/:model` | 价格表与曲线 |
| `GET/POST /api/admin/channels`、`PATCH/DELETE /api/admin/channels/:id` | 渠道 |
| `GET /api/admin/usage`、`/usage/daily`、`/usage/by-model` | 权威用量 |
| `GET /api/admin/quota`、`/upstream`、`/reports`、`/audit` | 额度、上游余额、旁证、审计 |
| `GET /health`、`GET /ready` | 存活 / 就绪（就绪同时检查数据库与网关） |

### 设备侧（Authorization: Bearer deviceToken）

| 路径 | 作用 |
|---|---|
| `POST /api/agent/join` | NovaFlow 账号令牌 → 设备令牌 + 网关配置 + 身份权限（子 token 明文只在这里出现一次）；旧 `token`/`joinKey` 仅作迁移兼容 |
| `GET /api/agent/config?appliedVersion=...` | 轻量轮询；版本未变回 `changed:false` |
| `GET /api/agent/quota` | 额度 / 用量快照 |
| `POST /api/agent/report` | 上报旁证并返回与权威计量的差额 |

### 团队插件库（设备令牌）

| 路径 | 作用 |
|---|---|
| `GET/POST /api/plugins` | 列表（按身份过滤）/ 上传（人人可做，≤32 MB） |
| `GET /api/plugins/:id/file` | 下载 |
| `POST /api/plugins/:id/review` | 审批（要 `plugins:approve`） |
| `DELETE /api/plugins/:id` | 删除（已上架的也要审批权限） |

旧版二进制摘要的核查与停机回填见 [插件库历史哈希修复 runbook](docs/runbooks/plugin-hash-repair.md)。

上传内容按 sha256 寻址落盘，同一份包只存一份；文件名只用于展示，不参与路径拼接。

### Gateway（Authorization: Bearer GATEWAY_ADMIN_TOKEN）

数据面：`GET /v1/models`、`POST /v1/chat/completions`。
管理面：`/api/users`、`/api/tokens`、`/api/channels`、`/api/logs`、`/api/usage*`、`/api/options`、`/api/pricing*`。接口含义见 [gateway/DESIGN.md](gateway/DESIGN.md)。

## 测试

```sh
npm test                     # 全跑
npm run test:gateway
npm run test:control-plane
npm run test:plugin
npm run test:mock            # 手工起假上游（127.0.0.1:3320）
```

单元/组件级在各包的 `test-*.mjs`；端到端在 `control-plane/test-e2e.mjs`，会自己拉起 Gateway、Control Plane 与假上游，用随机端口和临时库，覆盖建成员 → 签密钥 → 入网 → 真实调用 → 计费 → 白名单拦截 → 对账 → 改权限 → 密钥生命周期 → 插件库。全程不花真实额度；唯一会花钱的 `gateway/live-check.mjs` 不在测试范围内。约定见 [test/README.md](test/README.md)。

CI（`.github/workflows/ci.yml`）在 push 到 `main` 与 PR 上跑 `npm test`，并验证 Compose 配置可解析、两个镜像能构建。

## 相关文档

- [CONTEXT.md](CONTEXT.md) —— 领域词汇表
- [docs/adr/](docs/adr/) —— 架构决策记录
- [gateway/DESIGN.md](gateway/DESIGN.md) —— 网关设计与计费口径
- [docs/runbooks/docker-cutover.md](docs/runbooks/docker-cutover.md) —— 首次 Docker 切换
- [docs/agents/](docs/agents/) —— issue tracker、triage labels、domain docs 约定

## 许可与注意

- 控制面与插件为内部使用。
- 运行数据库（任何 `data/` 目录）含渠道 key 与令牌明文，已被 `.gitignore` 排除，不要提交。
- `.env` 与 `.dsh-fleet-deploy.json` 同样不入库。
