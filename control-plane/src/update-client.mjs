import http from 'node:http';
export function updateRequest(socketPath, token, action = 'status', body) {
  if (!socketPath) return Promise.resolve({ status: 200, body: { ok: true, update: { enabled: false, available: false, phase: 'disabled', message: '此服务器未配置宿主更新服务。' } } });
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: `/${action}`, method: action === 'status' ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, timeout: 5000 }, (res) => {
      let raw = '', size = 0;
      res.on('data', (chunk) => { size += chunk.length; if (size > 64 * 1024) req.destroy(new Error('更新状态过长')); else raw += chunk; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch { reject(new Error('更新服务响应无效')); } });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('更新服务暂时无响应')));
    req.on('error', () => reject(new Error('无法连接宿主更新服务，请管理员检查服务状态')));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
