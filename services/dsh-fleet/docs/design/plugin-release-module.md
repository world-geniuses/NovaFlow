# Plugin Release module

## 已确认范围

本轮深化现有团队插件库的列表、上传、审批、下载和删除，将授权、可见性、包校验、内容寻址、审计及文件与记录的协调集中到一个 module。Control Plane 的 HTTP routes 保留身份解析与传输职责。

保持现有 HTTP 路径、返回格式、状态码与产品规则兼容。上传时版本可以为空，审批结果可以再次修改；本轮不增加发布版本约束或审批状态转换限制。

`CONTEXT.md` 中的 Plugin Release 仍指已审批、版本明确的包。当前插件库也容纳待审、驳回与未填写版本的上传记录，不能仅凭记录存在就把它视为可部署的 Plugin Release。

逐 Device 的 Plugin Deployment、安装同意、等待启动与安装回执不属于本轮。ADR-0005 的固定版本与独立 Device 同意要求保持有效；宿主插件自身的 GitHub Release 更新也不属于本轮。

## 已确认的失败处理

文件与 SQLite 无法共同提交，允许留下没有记录引用的包文件，优先保护有效记录和共享包。

- 上传时包文件保存成功后才提交记录；记录与成功审计在同一个 SQLite 事务中提交。
- 审批结果与成功审计在同一个事务中提交。
- 删除时先提交记录删除与审计，确认没有其他记录引用后才清理包文件。
- 文件清理失败记录日志，保留残留文件供维护处理，并如实返回记录已删除。
- 不增加数据库结构，不改变历史哈希修复的停机、备份和保留旧文件规则。

## Interface 与验证

沿用已推荐的五个操作：`list(actor)`、`upload(actor, metadata, bytes)`、`review(actor, id, decision)`、`download(actor, id)`、`remove(actor, id)`。下载返回字节与下载元数据，不向 HTTP caller 暴露文件路径。授权、可见性和预期业务错误由 module 处理，HTTP adapter 映射到现有状态码与返回格式。

module 与 tests 使用同一个 interface，依赖现有 Store、真实临时 SQLite 和包目录；不引入只有一种实际用途的存储 adapter。审批允许 HTTP adapter 提供延迟读取的 decision，使无审批权限及不存在记录的请求仍先收到既有业务错误。

补充真正普通成员上传、审批与删除授权、共享文件保留、二进制内容寻址、大小限制、上传／审批／删除与审计失败回滚、文件写入失败及清理失败的行为验证。保留已有 HTTP 路径、鉴权、状态码和下载字节验证，以及历史摘要维护测试。

## 已核对的实现依据

- `control-plane/src/server.mjs`：重构前，团队插件库的校验、权限、文件操作与审计直接嵌在 HTTP routes 中。
- `control-plane/src/store.mjs`：插件记录的 CRUD 与下载计数。
- `scripts/plugin-hash-repair.mjs` 与 `docs/runbooks/plugin-hash-repair.md`：历史摘要修复有独立的停机、备份与保留旧文件规则。本轮保留该维护流程。
- `control-plane/test-e2e.mjs`：保留 HTTP 上传、审批、可见性与原始字节下载验证；原先“普通成员能上传”的身份已在前序测试升为管理员，已修正测试名称，真正普通成员上传由独立 module／HTTP 测试覆盖。

## 验证记录

module 行为测试 15 项、真实 HTTP 测试 5 项通过。完整 `npm test` 入口共 511 项通过，包含原有二进制上传／下载、Device 凭据、Provider 应用和历史摘要修复测试。JavaScript 语法与 `git diff --check` 通过。容器运行测试在本机跳过，未将其计为实际容器验证。

实现已完成。相对 `9671642` 的变更已由两个独立 sub-agents 按 Standards 与 Spec 审查：两条轴线各 0 项可操作的新发现。
