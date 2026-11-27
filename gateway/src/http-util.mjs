// HTTP 小工具：数据面与管理面共用。
import { GateError } from './admission.mjs';

export const MAX_BODY_BYTES = 32 * 1024 * 1024;

export const json = (res, status, body) => {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s) });
  res.end(s);
};

/** 错误统一成 OpenAI 风格的 { error: { message, type, code } }，客户端（dsh）认这个形状 */
export const sendError = (res, status, code, message) =>
  json(res, status, { error: { message, type: 'fleet_error', code } });

export function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new GateError(413, 'body_too_large', '请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new GateError(400, 'invalid_json', '请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}
