import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

const COOKIE = 'fleet_console';
const TTL = 8 * 60 * 60 * 1000;
const TYPES = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'style.css': 'text/css; charset=utf-8', 'assets/vendor-presets.json': 'application/json; charset=utf-8', 'woff2': 'font/woff2' };
const FILES = ['index.html', 'app.js', 'style.css', 'assets/vendor-presets.json', ...[400, 500, 700].map((weight) => `assets/satoshi-${weight}.woff2`)];

export function createAdminConsole({ store, publicBase, gateway, now = Date.now }) {
  // ponytail: 会话保存在单进程内存；部署多实例时改为共享存储。
  const sessions = new Map(), attempts = new Map(), passwordVersions = new Map();
  const files = new Map(FILES.map((name) => [name, readFileSync(new URL(`./admin/${name}`, import.meta.url))]));
  const origin = (req) => new URL(publicBase(req)).origin;
  const secure = (req) => Boolean(req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
  const cookie = (req) => String(req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const setCookie = (req, res, value, age) => res.setHeader('set-cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure(req) ? '; Secure' : ''}`);
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const invalidate = (employeeId) => {
    passwordVersions.set(employeeId, (passwordVersions.get(employeeId) || 0) + 1);
    for (const [token, value] of sessions) if (value.employeeId === employeeId) sessions.delete(token);
  };
  const memberActor = (employeeId) => {
    const employee = store.getEmployee(employeeId);
    if (!employee || employee.status !== 'active') return null;
    const { role, permissions } = store.permissionsOf(employee.id);
    if (!permissions.includes('view')) return null;
    return { kind: 'employee', label: employee.username, employee, role, perms: permissions };
  };
  const session = (req) => {
    const token = cookie(req), value = sessions.get(token);
    if (!value) return null;
    const actor = value.expires > now() ? memberActor(value.employeeId) : null;
    if (!actor) { sessions.delete(token); return null; }
    return { ...value, actor };
  };
  const writeAllowed = (req) => {
    if (req.headers.origin !== origin(req)) return false;
    const value = session(req);
    const supplied = Buffer.from(String(req.headers['x-fleet-csrf'] || ''));
    const expected = Buffer.from(value?.csrf || '');
    return expected.length > 0 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  const info = (value) => ({ ok: true, username: value.actor.label, employeeId: value.employeeId, role: value.actor.role?.name,
    permissions: value.actor.perms, csrf: value.csrf, expiresAt: new Date(value.expires).toISOString() });
  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/' || pathname === '/admin') {
      if (!['GET', 'HEAD'].includes(req.method)) return false;
      res.writeHead(302, { location: '/admin/' }); res.end(); return true;
    }
    if (!pathname.startsWith('/admin/')) return false;
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!['/admin/session', '/admin/password'].includes(pathname)) {
      const name = pathname.slice('/admin/'.length) || 'index.html', content = files.get(name);
      if (!content || !['GET', 'HEAD'].includes(req.method)) { json(res, 404, { ok: false, error: '页面不存在' }); return true; }
      res.writeHead(200, { 'content-type': TYPES[name] || TYPES.woff2, 'content-length': content.length,
        'cache-control': name.endsWith('.woff2') ? 'public, max-age=86400' : 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : content); return true;
    }
    if (req.method === 'GET' && pathname === '/admin/session') {
      const value = session(req);
      json(res, value ? 200 : 401, value ? info(value) : { ok: false, error: '请登录管理后台' }); return true;
    }
    if (req.headers.origin !== origin(req)) { json(res, 403, { ok: false, error: '请从当前后台页面登录' }); return true; }
    const host = new URL(origin(req)).hostname;
    if (!secure(req) && !['localhost', '127.0.0.1', '[::1]'].includes(host)) {
      json(res, 403, { ok: false, error: '请通过 HTTPS 登录管理后台' }); return true;
    }
    if (req.method === 'DELETE' && pathname === '/admin/session') {
      if (!writeAllowed(req)) { json(res, 403, { ok: false, error: '会话校验失败，请刷新页面' }); return true; }
      sessions.delete(cookie(req)); setCookie(req, res, '', 0);
      json(res, 200, { ok: true }); return true;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, error: '不支持此操作' }); return true; }
    const changing = pathname === '/admin/password';
    const current = changing ? session(req) : null;
    if (changing && !current) { json(res, 401, { ok: false, error: '请重新登录' }); return true; }
    if (changing && !writeAllowed(req)) { json(res, 403, { ok: false, error: '会话校验失败，请刷新页面' }); return true; }
    for (const [token, value] of sessions) if (value.expires <= now()) sessions.delete(token);
    for (const [address, value] of attempts) if (value.until <= now()) attempts.delete(address);
    const address = req.socket.remoteAddress;
    if (sessions.size >= 1000 || attempts.size >= 2048 || (attempts.get(address)?.count || 0) >= 20) {
      res.setHeader('retry-after', '60'); json(res, 429, { ok: false, error: '验证尝试过多，请一分钟后重试' }); return true;
    }
    const attempt = attempts.get(address) || { count: 0, until: now() + 60_000 };
    attempt.count++; attempts.set(address, attempt);
    try {
      let bytes = 0; const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8192) { json(res, 413, { ok: false, error: '提交内容过长' }); return true; }
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
      const username = changing ? current.actor.label : typeof body?.username === 'string' ? body.username.trim().toLowerCase() : '';
      const password = changing ? body?.currentPassword : body?.password;
      const failed = () => {
        json(res, changing ? 400 : 401, { ok: false, error: changing ? '当前密码不正确，请重新输入' : '登录失败，请核对账号、密码和看板权限' });
      };
      if (!username || username.length > 60 || typeof password !== 'string' || !password || password.length > 128) {
        failed(); return true;
      }
      const employee = store.getEmployeeByUsername(username);
      // 防止旧密码校验的迟到响应在改密后创建会话。
      const passwordVersion = passwordVersions.get(employee?.id) || 0;
      const user = await gateway.verifyLogin(username, password);
      const actor = employee && memberActor(employee.id);
      if (!user || !actor || user.id !== (actor.employee.novaflow_user_id ?? actor.employee.gateway_user_id) || passwordVersion !== (passwordVersions.get(employee.id) || 0)
        || (changing && session(req)?.csrf !== current.csrf)) { failed(); return true; }
      if (changing) {
        if (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 128) {
          json(res, 400, { ok: false, error: '新密码需为 12–128 个字符' }); return true;
        }
        await gateway.setUserPassword(user.id, body.password);
        invalidate(employee.id); attempts.delete(address); setCookie(req, res, '', 0);
        store.audit(actor.label, 'employee.password', actor.label, '修改登录密码');
        json(res, 200, { ok: true }); return true;
      }
      const token = randomBytes(32).toString('base64url');
      const value = { employeeId: employee.id, csrf: randomBytes(24).toString('base64url'), expires: now() + TTL, actor };
      store.audit(actor.label, 'console.login', 'admin', '账号密码登录');
      sessions.delete(cookie(req)); sessions.set(token, value); attempts.delete(address);
      setCookie(req, res, token, TTL / 1000);
      json(res, 200, info(value));
    } catch {
      json(res, 503, { ok: false, error: '暂时无法验证账号，请稍后重试' });
    }
    return true;
  }
  return { handle, invalidate, actor: (req) => session(req)?.actor || null, hasCookie: (req) => Boolean(cookie(req)), writeAllowed };
}
