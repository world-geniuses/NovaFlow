import assert from 'node:assert/strict';
import { assertGatewayProtocol } from './src/gateway-compatibility.mjs';
assertGatewayProtocol(null,1);
assertGatewayProtocol('1',1);
assertGatewayProtocol('2',1);
assert.throws(()=>assertGatewayProtocol('1',2),/需要网关接口协议 2.*后台更新/);
assert.throws(()=>assertGatewayProtocol('invalid',1));
console.log('结果：5 通过 / 0 失败');
