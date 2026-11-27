# 自研网关（gateway/）

团队自己的 LLM 网关，**替掉 new-api**。目标不是复刻 new-api，而是只保留它的
**关键业务逻辑**，并由它统一管理团队的一整套网关联资源（成员 · 令牌 · 配额 · 模型 · 渠道 · 插件）。

## 为什么不用 new-api

1. **new-api 是 AGPL-3.0**，团队内部跑、再装到员工机器上，许可证义务会一路跟着走。
2. 它的重后台（兑换码 / 充值 / 支付 / 公告 / 多任务插件 / 模型广场 / 多租户）对「团队内部一个网关」的用法 90% 是负担。
3. 我们只要得到它这七件事：OpenAI 兼容推理面、令牌→模型白名单、账号额度硬闸门、按模型选渠道、
   分时计价、每请求计量、上游账户余额。

**已经实测确认的 new-api 行为是设计输入，不是要复刻的功能清单** —— 见文末「必须继承的行为」。

## 与现网的关系（迁移与回退）

| | 现状 | 目标 |
|---|---|---|
| 员工端 dsh | 指向 new-api 的 OpenAI 兼容面 | **不变**（仍走 `/v1`），只换 baseURL |
| 控制面 | `control-plane/src/newapi.mjs` 客户端 | 换成 `gateway-client.mjs`（管理面由我们自己定，不必兼容 new-api 的路由形状） |
| 「团队设置」页 | 走控制面 | 不变，后续增补渠道/令牌/配额分支 |

因为**员工端只依赖 OpenAI 兼容面**，网关可以先并行起在新端口 → 影子比对 → 再切 `GATEWAY_BASE`。
回退就是把 baseURL 指回 new-api，一条配置的事。这是整个迁移的安全阀。

## 数据模型（SQLite，node:sqlite，零外部依赖）

```
users    (id, username, password_hash, display_name, quota, group_name, role, status, created_at)
tokens   (id, user_id, name, key, model_limits, model_limits_enabled,
          remain_quota, unlimited_quota, status, used_quota, created_at, accessed_at)
channels (id, name, type, base_url, api_key, models, group_name, status,
          priority, weight, balance, balance_updated_at)
logs     (id, created_at, request_id, user_id, username, token_id, token_name,
          channel_id, model_name, prompt_tokens, completion_tokens, cache_tokens,
          quota, use_time_ms, is_stream, status, other)
options  (key, value)   -- quota_per_unit / quota_display_type / usd_exchange_rate / model_pricing / model_ratio ...
```

与 new-api 的两处**有意不同**：

- `tokens.key` 存**明文**（本地团队网关，控制面要能把 key 一次性交给员工端；new-api 也是明文，
  但它有「取 key 要先过安全校验」那套动作，我们不需要）。文件权限靠 DB 文件 0600 保证。
- 不再有 `mode:add` 之类的怪接口，管理面直接给出语义化的路由。

## 计费口径（必须与现网一致，否则历史账对不上）

- 内部记账单位是 **quota**，`quota_per_unit = 500000` → 1 个货币单位。
- 模型价写成**表达式**，变量 `p`=输入(缓存未命中)、`cr`=缓存命中、`c`=输出、`cc`=cache write、
  `len`=上下文长度；系数单位是 **USD / 百万 token**。
- 换算：`quota = round( expr(tokens) / 1e6 * quota_per_unit * group_ratio )`

  实测校准（new-api 真值 → 我们的公式复现值）：

  | 场景 | 表达式 | tokens | new-api 实扣 | 公式 |
  |---|---|---|---|---|
  | deepseek-flash 谷时 | `p*0.15 + cr*0.003 + c*0.6` | p=35 c=16 | **7** | 7.425 → 7 ✓ |
  | e2e 固定价 | `p*1 + c*2` | p=1200 c=300 | **900** | 900 ✓ |

- 分时：峰时 = **UTC 周一至周五 01:00–04:00 与 06:00–10:00**（不含中国法定节假日），其余全部谷时，谷时半价。
- 渠道与模型均可覆写倍率；`group_ratio` 用于团队/分组加价。
- **没配价的模型一律拒绝，不做兜底倍率。** 这是从现网踩出来的教训：new-api 对不在倍率表里的模型
  静默套用 37.5 的兜底倍率，比真实价高两个数量级（`deepseek-v4-flash` 上线时就是这么被超收 68 倍的）。
  自研网关宁可返回一个明确错误（「模型 X 未配置价格，请联系管理员」），也不猜。

## 接口契约

**数据面（对员工端、对 dsh）—— OpenAI 兼容，必须严格**

```
GET  /v1/models                 只列该 token 白名单 ∩ 渠道可用
POST /v1/chat/completions       流式与非流式；透传上游 SSE；末块必须带 usage
```

**管理面（对控制面）—— 我们自己定**

鉴权：`Authorization: Bearer <GATEWAY_ADMIN_TOKEN>`（机器对机器，不配就整体 503）。
金额口径：接口里的 `amount` / `quota` / `remainQuota` 一律是**货币单位**（1 = 1 美元额度），
乘 `quota_per_unit` 换成内部 quota 由网关负责。

```
GET    /api/users                  GET  /api/users/find?username=      GET /api/users/:id
POST   /api/users                  POST /api/users/:id/quota {amount}
GET    /api/tokens?userId=         POST /api/tokens                  PATCH/DELETE /api/tokens/:id
GET    /api/tokens/:id/key         取明文 key（一等接口，不用过安全校验）
GET    /api/channels               POST /api/channels               PATCH/DELETE /api/channels/:id
GET    /api/channels/:id/balance   上游账户余额（**带币种**；不支持的类型报错而不是返回 0）
GET    /api/logs?username=&model=&start=&end=&page=&pageSize=
GET    /api/usage?username=&start= 窗口汇总（四桶 + 请求数）
GET    /api/usage/daily?days=      按天趋势（本地日历切天，缺数据的天补 0）
GET    /api/usage/by-model?start=  按模型聚合（看板画分布用，与上面同源，只多切一维）
GET    /api/options                PUT /api/options                  GET /api/pricing
```

两处相对 new-api 的**有意简化**：

- **不需要「以员工身份登录」才能管他的令牌** —— 那是 new-api 的权限模型带来的绕路。
  控制面因此少维护一套员工口令派生逻辑的调用链。
- **列令牌不带 key**，只有 `POST /api/tokens`（刚建好，正要用）与 `GET /api/tokens/:id/key` 会给出明文。

## 验证与旧网关迁移

`npm test` 使用临时库和假上游验证计价、存储、SSE 转发、准入、计量与管理接口，不依赖任何企业的运行数据。`live-check.mjs` 可对企业自己配置的真实上游验证 SSE 和 usage 字段，会消耗该上游的额度。

从 new-api 迁移时使用 `migrate-from-newapi.mjs` 和 `shadow-compare.mjs`，具体命令见脚本文件头。仓库不附带迁移源数据库、实验账号或旧部署备份。迁移应先在企业自己的副本上执行 dry-run，再验证：

1. 子 token 的 key 原样保留，已有 Device 无须换凭据。
2. 使用该安装的 `CP_SECRET` 重设 Gateway 用户密码，并通过 `--cp-db` 按 token 名对齐 Device 的 Gateway token id。
3. 计量日志在目标尚无日志时迁入，重复执行不应翻倍。
4. 用相同请求比较额度与缓存分桶；缓存命中和未命中必须分别计价。
5. 切换前保存企业自己的数据库与配置备份，验证完成后按企业的数据保留规则处理。

## 必须继承的行为（都是从 new-api 实测里踩出来的）

1. **上游必须支持 SSE 流式**，且末块要给 `finish_reason` —— 否则 dsh 会报
   `Stream ended without finish_reason` 并重试 5 次。桩上游只回非流式 JSON 就会踩这个。
2. **usage 取上游回报值**，不要本地估算：`usage_billing_path = upstream`。
3. **缓存命中 token 要单独记账**（`cache_tokens`）：它单价只有未命中的 1/50，不拆出来会把成本结构看错一个数量级。
4. **额度归零 → 403**，文案要让员工看得懂；令牌级额度是**软**的（可扣成负数），真正的闸门是账号额度。
5. **失败请求也要计 prompt 费**（new-api 实测如此：3 次失败各扣 1823 quota）。
   —— **已拍板：保留**。上游确实已经收了这笔钱，不记就是账实不符；迁移期间也和现网连续。
   实现上要注意：失败发生在「已收到上游 usage」之后才计实际值，收不到 usage 时用请求体估算 prompt 长度，
   并在日志 `status` 字段标出失败原因，便于控制面区分。
6. 日志是**唯一权威计量**：字段要够控制面做对账（prompt/completion/cache tokens + quota + 命中档位）。
7. 币种只影响**展示**：内部恒为 quota，`quota_display_type` + `usd_exchange_rate` 决定渲染。
