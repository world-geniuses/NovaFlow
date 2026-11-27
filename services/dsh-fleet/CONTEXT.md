# dsh-fleet

dsh-fleet 管理团队使用的 DSH 实例、LLM 网关与用量控制。这个上下文把成员设备、网关凭据和控制面权限连接成一个统一的接入模型。

## Language

**Gateway**:
团队 LLM 数据面和管理面的服务，负责推理请求、渠道路由、计价、额度与计量。
_Avoid_: proxy, new-api

**Control Plane**:
面向管理员和已入网设备的编排服务，管理成员、策略、设备、密钥与权限。
_Avoid_: backend, admin server

**Agent Plugin**:
安装在 DSH 宿主中的客户端组件，负责入网、应用网关 provider、展示团队设置页。
_Avoid_: employee app, enterprise client

**Device**:
一台运行 DSH 宿主并安装 Agent Plugin 的实例。重新入网或更换所属 Member 后仍是同一台 Device；同一安装内切换 profile 不产生新 Device。
_Avoid_: user, employee

**Member**:
团队里的一个人，拥有一个 Role，可以有多台 Device。
_Avoid_: user, account

**Role**:
一组 Permission 的命名集合；Member 的身份就是它。界面称「权限组」。
_Avoid_: group, 密钥分组, permission set

**Permission**:
一项可授予 Member 的能力，例如改价、管渠道、管成员。
_Avoid_: scope, grant, capability

**NovaFlow Account**:
成员入网时使用的账号。账号的团队归属决定它属于哪个 Control Plane；账号在团队里的角色决定新建 Member 是管理员还是普通成员。
_避免_: 网关密钥, Join Key

**Join Key**:
旧安装的迁移兼容凭据。新客户端不再签发或使用；保留它只为让尚未重新入网的设备继续工作。
_避免_: invite code, login token, 分组密钥

**Enroll**:
Device 使用 NovaFlow 账号向 Control Plane 换取设备身份和网关配置的过程。
_避免_: login, register

**Data Plane**:
Gateway 中处理 LLM 推理请求的部分。
_Avoid_: model API

**Admin Plane**:
Gateway 与 Control Plane 中用于管理渠道、成员、额度、价格与权限的接口。
_Avoid_: dashboard, UI

**Channel**:
Gateway 中指向一个上游 LLM 服务的路由配置。
_Avoid_: provider, upstream

**Provider**:
Agent Plugin 写入 DSH profile 的模型接入配置。
_Avoid_: channel, vendor

**Provider Application**:
Device 为当前 DSH profile 落实 Provider 配置与所引用凭据的过程；只有两者都完成才算应用完成，收到团队配置并不代表已应用。
_Avoid_: Enroll, 配置接收

**Quota**:
Control Plane 与 Gateway 维护的成员可用额度。
_Avoid_: balance, budget

**Metering**:
Gateway 对每次推理请求产生的 token 与费用记录。
_Avoid_: logging, analytics

**Usage Report**:
Device 对 DSH 模型调用用量的观察记录，归属于上报时的 Member，并标明模型来源与数据完整性；Device 更换 Member 不改变历史用量归属。成员自配模型的团队统计以这类上报为依据。
_Avoid_: Gateway 账单, 权威计量

**Personal Usage**:
当前 Member 的模型调用用量，界面称「个人用量」；同一 Member 的多台 Device 的用量归属于该 Member。
_Avoid_: Device 用量, 管理员专属用量

**Team Usage**:
团队模型调用用量，界面称「团队用量」；按 Member、模型和时间查看汇总及成员明细，并区分 Gateway 计量与成员自配模型上报。
_Avoid_: Gateway 总用量, Device 排行

**Plugin Release**:
团队插件库中已审批、版本明确的一份插件包，是管理员下发和成员同意安装的具体内容。
_Avoid_: 最新版, 任意安装地址

**Plugin Deployment**:
管理员向选定 Member 的全部或指定 Device 下发某个 Plugin Release 的安装任务；每台 Device 独立同意并反馈安装进度，版本更新需要再次确认。
_Avoid_: Member 一次同意全部设备, 静默更新

**Reconcile**:
Control Plane 将成员策略和额度同步到 Gateway 的过程。
_Avoid_: sync, update
