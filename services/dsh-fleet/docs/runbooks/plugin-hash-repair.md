# 团队插件库历史哈希核查与回填

先部署包含 `0792747` 的 Control Plane，确认运行中的 `sha256(Buffer)` 按原始字节计算。
GitHub CI 通过或 `/ready` 返回 200，均不能单独证明线上已包含该修复。

## 默认只读核查

```sh
node scripts/plugin-hash-repair.mjs --db /path/to/control-plane.db
```

脚本不启动 Store、不初始化库，也不改文件或记录。输出 JSON，包含记录 id、文件名和上传者，
便于核对原始包。文件必须存在、是普通文件、大小与记录相符，并且按旧算法
`SHA256(String(buffer))` 能得到旧路径中的摘要。已经使用真实摘要的记录无需修改。

多个记录共用旧摘要时，现存文件无法区分正常重复上传与真实碰撞，一律标为
`shared_legacy_hash`，交由维护者核对原包；不能自动假定后传记录也属于现存内容。
这可能保留正常重复包的旧摘要，换取不把丢失的包错误认证为完好。
单条记录回填只保证当前可下载字节不变，也不能据此证明它一定等于最初上传的原包。

## 停机回填

先备份，并安排 Control Plane 的维护窗口。普通进程需先停服务；Compose 可使用 backup
容器读取同一数据 volume，且不启动依赖服务：

```sh
docker compose build backup
docker compose run --rm --no-deps -T backup node scripts/plugin-hash-repair.mjs
docker compose stop control-plane
docker compose run --rm --no-deps -T backup node scripts/plugin-hash-repair.mjs \
  --apply --source-stopped --backup-dir /var/lib/dsh-fleet-backups/plugin-hash-repair
docker compose up -d --no-deps control-plane
```

手工进程停机后可运行：

```sh
node scripts/plugin-hash-repair.mjs --db /path/to/control-plane.db \
  --apply --source-stopped --backup-dir /path/to/backups
```

`--source-stopped` 是操作者对服务已停机的声明，脚本不会自行停进程。
脚本使用 SQLite backup API 生成独立一致性备份，校验完整性；随后用排他复制创建真实哈希
文件，校验字节、持久化文件，再在一个 SQLite 事务中更新摘要。已有正确目标文件可复用，
内容不同的目标不覆盖。旧路径始终保留，使数据库回滚、进程中断和备份恢复仍能找到旧内容。
这是文件与行成对维护的策略；文件系统与 SQLite 没有共同事务，直接 rename 并非唯一或最稳妥的做法。

缺文件、旧算法校验失败、大小不符、共享旧摘要或目标冲突的记录均保留原状并报告。
数据库写入失败会回滚全部行；可能留下未引用的新文件，重试可复用，不自动删除。
旧文件的清理是独立维护操作，需等备份保留期结束并确认没有引用后再做。

退出码：`0` 表示核查/回填成功且无待核对项；`2` 表示存在需要人工核对的记录（其他可修复
项仍可能已回填）；`1` 表示操作失败。恢复服务前检查输出，并在恢复后核对 `/ready`、下载字节
和真实摘要。保存备份路径及报告，勿将生产数据库或报告中的成员信息提交到仓库。

若原始包已经因碰撞而没有被保存，回填无法恢复它。根据报告联系上传者确认/重传原包；
不能仅凭文件通过旧哈希校验就声称所有历史上传内容都完好。
