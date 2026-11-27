export function assertGatewayProtocol(value, minimum) {
  const current = value == null ? 1 : Number(value);
  if (!Number.isSafeInteger(current) || current < minimum) throw new Error(`当前插件需要网关接口协议 ${minimum}，此网关为 ${current}；请管理员在网关后台更新网关。`);
}
