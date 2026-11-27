# test/ —— 测试的家

这个目录专门负责测试：**统一入口** + **共用夹具**。各包自己的 `test-*.mjs` 留在包内
（挨着 `src/`，改一处就能顺手 `node gateway/test-store.mjs` 跑一处），这里不再放业务代码，
也不放"跑过就算"的实验脚本（那些进 `archive/`）。

```
test/
  run-all.mjs         统一入口：跑遍所有包的 test-*.mjs，汇总通过/失败，有失败非零退出
  mock-upstream.mjs   假上游夹具（OpenAI 兼容 + 流式 + /user/balance；支持 mock_cache_hit 注入口）
gateway/test-*.mjs       6 个：pricing / store / relay / server / admin / migrate
control-plane/test-e2e.mjs  端到端（自己拉起网关 + 控制面 + 假上游，随机端口，不花真实额度）
agent-plugin/test-*.mjs  3 个：apply（provider 变换）/ presets（厂商预设）/ join-key（密钥格式）
```

## 怎么跑

```sh
npm test                     # 全跑（约 300 条断言）
npm run test:gateway         # 只跑某个包
npm run test:control-plane
npm run test:plugin
node test/run-all.mjs        # 等价于 npm test（不想用 npm 也行）
```

`run-all.mjs` 按「结果：N 通过」这行统一读结果，所以加新包只要把它的 `test-*.mjs` 放进上面的
`PACKAGES` 列表即可。哪个测试中途崩了（语法错、端口占着），它会**把最后几行原文打出来**再继续跑，
不会让一个挂掉的测试掩盖后面的结果。

## 假上游怎么用

**不用手动起**：`control-plane/test-e2e.mjs` 自己 `startMockUpstream({ port: 0 })` 拿一个随机空闲端口，
跑完关掉 —— 所以不会有「忘了起假上游 → 一堆转发断言全红」，也不占固定端口、能并行跑。

要手工实验（比如拿 curl 打它、或给 lab 环境配一个假渠道）才需要起常驻进程：

```sh
npm run test:mock            # 127.0.0.1:3320
```

## 约定

- 每个测试文件自己准备夹具（`mkdtempSync` 建临时库）并在结尾清理，互不依赖、可单独跑。
- **不碰真实额度**：需要上游的一律走假上游；`gateway/live-check.mjs` 是唯一会花真钱的脚本，
  它**不在**这个目录里，也不在 `npm test` 的范围内。
- 断言失败要让进程以非零码退出（`process.exitCode = 1`），否则统一入口看不出失败。
