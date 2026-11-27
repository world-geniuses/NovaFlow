# Member 团队状态 module

## 已确认范围

集中管理当前 Member 与 Permission、团队快照、写操作进度和临时 Join Key 交付状态。共用团队快照的页面统一接入，处理身份切换、旧响应覆盖和创建部分成功。

本轮保留页面布局，不增加跨 Device 偏好同步或 Plugin Deployment。Member、Role、Permission、Join Key 和 Device 沿用 CONTEXT.md 定义，不新增领域术语。

## 已确认兼容要求

保留现有 HTTP 路径、返回格式、服务端权限规则和轮询周期。Control Plane 继续独立鉴权；前端状态不作为授权依据。

客户端沿用 classic script，不增加打包器。以独立于 React 的 module 集中状态协调，React 与 HTTP 作为 adapter。生产 adapter 与可控响应顺序的测试 adapter 使用同一 interface。

## 已核对依据

- agent-plugin/src/client/index.js 的 useTeam 仅依赖 enabled；同权限 Member 切换不会立即失效，旧响应可以在禁用后填回状态，较早请求也可以覆盖较新结果。
- MembersBranch 的创建流程先创建 Member，再签发 Join Key；签发失败仍会清空表单，没有保留恢复进度。临时交付结果依赖成员页面常驻。
- agent-plugin/src/dsh-plugin.mjs 提供 status、admin/team 和 admin/action；每次管理请求使用宿主当前凭据。
- ADR-0004：Permission 属于 Member 的 Role；Join Key 只用于入网。
- ADR-0006：Device 在更换 Member 后保持身份，因此不能仅以 Device ID 隔离 Member 状态。

### 创建与恢复的实际合约

- POST /api/admin/employees 对规范化后的重复 username 返回 409，不重复插入；Member 插入在 Gateway 配置工作之前，因此记录存在不能证明整条创建流程成功。
- 创建 Member 和签发 Join Key 分别需要 members:write 与 keys:write。
- 对已有 Join Key 再次创建返回 409，停用的 Join Key 仍占用该 Member 的唯一位置。
- 有 keys:write 时，GET /api/admin/join/keys 可以返回现有 key 与 token；客户端关于只能显示一次的旧文案不符合实际合约。
- 重建会替换 Join Key 及 ID；处于 pending_action 时由服务端恢复流程继续处理，不应自动重复重建。revoked_at 或 pending_action 存在时不能把列出的 token 当作可用凭据交付。
- 本轮只协调前端恢复，不把 Member 插入与 Gateway 配置改为原子事务，也不新增幂等请求合约。

## 已确认状态规则

页面观察到 Control Plane、Member、Device 绑定信息、入网／吊销状态或 Permission 变化后，立即失效受影响的团队数据、写操作提示、创建恢复进度和临时 Join Key 交付结果。不能只看 enabled 或 Device ID。相同身份、相同 Permission 下刷新失败可以保留上次成功快照，但必须标明未刷新；较早请求不能覆盖较新结果。

身份变化仍由现有轮询以及 Enroll／解绑后的刷新发现，不承诺实时发现页面尚未观察到的宿主凭据变化。前端取消等待不代表已经发送的写操作被撤销；旧结果不能更新新身份页面，后续创建／签发步骤必须停止。

## 已确认写操作与恢复

一次写操作或两步创建期间阻止重复提交。写入结果与刷新结果分别记录；写入成功但刷新失败时返回成功结果，提示操作成功而数据刷新失败，不诱导重做写操作。

Member 创建成功但 Join Key 签发失败时保留已创建 Member 的 ID 与恢复进度，只重试签发。只有 members:write 时允许仅创建 Member，明确提示需要有 keys:write 的管理员签发。

响应丢失时先读取实际状态，不自动重放写操作，不自动再次发放额度或重建密钥。Member 记录存在不能证明 Gateway 配置全部完成，无法确认的创建结果显示为待核实。Join Key 响应丢失或重复创建冲突时，可以根据 employee_id 读取已存在的有效密钥恢复交付；停用及 pending 状态只显示对应状态，不自动激活或重建。

## 已确认 Join Key 交付生命周期

临时交付结果只保存在页面 module 的内存中，导航切换时保留，不依赖隐藏的成员页面常驻。关闭交付提示、刷新页面、切换身份或失去 keys:write 时清除，不写入浏览器存储。后台快照发现密钥已经替换、停用或处于 pending 状态时同步清除过期交付结果。

修正“只显示这一次”的过时文案；现有 keys:write 读取规则不变。

## Interface 与落地

独立于 React 的 createMemberTeamState 接收 status／team／action transport adapter；快照与订阅供页面渲染，刷新、写操作、创建 Member、签发／恢复 Join Key 与关闭交付作为同一个 interface 的命令。请求代次、状态失效与两步流程协调藏在 module 内。

生产与测试使用同一 interface，不通过私有状态验证。客户端仍由现有宿主 loader 注册；不增加 HTTP 路由、持久化字段或打包步骤。既有 Member／Role／Join Key 与共用团队快照的价格、渠道等 caller 接入 module；其他页面按身份与权限变化清理自身临时状态。

所有使用行为已按推荐确认，实现与验证已完成。

## 验证目标

通过生产页面使用的同一个 module interface 验证：同 Permission 的 Member 切换、失去 Permission 后旧响应到达、并发刷新响应倒序、身份变化发生在两步创建之间、Member 创建成功但 Join Key 签发失败，以及页面切换和身份切换时的交付状态。

现有 classic script 可以完整载入 Node VM，使用宿主 loader 的替身注册，再以可控 promise adapter 驱动状态变化。保留已有主题、静态资源与宿主 HTTP 验证。

## 实现与验证记录

实现已接入：createMemberTeamState 持有页面快照、请求代次、写进度与交付结果；useMemberTeam 只负责 HTTP 与 React 订阅／轮询；共用快照的 caller 使用同一个写入口。成员页面正常按导航挂载／卸载，其他分支随观察到的身份／权限变化重建临时状态。

module 行为验证 24 项、宿主注册页面的交互验证 2 项通过。完整 npm test 共 537 项通过；JavaScript 语法与 git diff --check 通过。容器运行测试在本机跳过，未计作实际容器验证。

宿主将 Control Plane 错误包装成相同的 ok:false 返回，无法保证失败发生在写入之前，因此这些返回也先读取实际状态并提示结果待核实。可靠的 Join Key 观察单独保留，后续刷新失败或 join:null 不会抹掉已知停用／pending 状态，也不会重新交付旧凭据。会使旧 Join Key 失效的写操作开始时清除对应交付结果。

## Standards

相对 d1a36c8 的初审发现 2 项：Join Key 交付校验的重复与不一致、username 规范化跨 caller 重复。已统一规范化与有效密钥校验，并保留可靠密钥观察，覆盖刷新失败及部分返回的竞态。最终复查 0 项剩余问题。

## Spec

初审发现 4 项：await write 后的身份切换窗口、刷新失败恢复已停用密钥、宿主包装的响应丢失未读取状态，以及恢复时漏掉停用／pending 提示。全部修复；复查进一步发现的部分返回丢失已知状态也已补齐。微任务顺序、响应倒序、部分返回与未知写入结果均有回归验证，最终复查 0 项剩余问题。
