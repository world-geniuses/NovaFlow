// dsh-fleet 团队设置页（浏览器侧插件，所有实例共用；能看见哪些分支由身份决定）。
//
// 形态说明：dsh 的客户端插件包是「classic script + 工厂函数」——由 __ModuleLoader__.load 注册，
// 依赖通过工厂的 require 从宿主的客户端模块表解析。我们不用 JSX，所以**不需要打包器**，
// 这个文件手写即可（要写 JSX/TS 再按 dsh-passwords 的方式上 esbuild）。
//
// 视觉沿用已确认的团队原型：暖白、炭黑与柠檬黄。页面仍通过 DSH 宿主接口读写真实数据，
// 不加载原型演示状态；尚无服务端能力的协作功能明确显示未接入。
// React and tests use the same state interface; transports own HTTP, not identity or request ordering.
function normalizeMemberUsername(username) {
  return String(username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function createMemberTeamState(transport) {
  let snapshot = { self: { loading: true }, team: { loading: true }, context: null, busy: false, msg: null, creation: null, issued: null };
  let epoch = 0, statusRequest = 0, teamRequest = 0, keyVersion = 0, observedKeys = null;
  const listeners = new Set();
  const publish = (patch) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener(snapshot);
  };
  const errorText = (error) => String(error?.message || error);
  const checked = (data) => { if (data.ok === false) throw new Error(data.error || '请求失败'); return data; };
  const can = (permission) => Boolean(snapshot.self.enrolled && !snapshot.self.revoked && snapshot.self.permissions?.includes(permission));
  const activeKey = (key) => Boolean(key?.token && !key.revoked_at && !key.pending_action);
  const keyStateText = (key) => key?.pending_action ? 'Gateway 吊销未完成，正在自动重试，请等待'
    : key?.revoked_at ? 'Join Key 已停用，请在密钥管理中明确恢复或重建' : '密钥尚未签发';
  const deliver = (employee, key) => publish({ issued: { keyId: key.id, employeeId: employee.id,
    username: key.employee_username || employee.username, token: key.token } });
  const contextOf = (self) => JSON.stringify([self.controlPlane, self.deviceId, self.auth?.employee,
    Boolean(self.enrolled), Boolean(self.revoked), self.selfRole?.id, [...new Set(self.permissions || [])].sort()]);
  async function refreshSelf() {
    const request = ++statusRequest;
    try {
      const self = { ...checked(await transport.readStatus()), loading: false };
      if (request !== statusRequest) return false;
      const context = contextOf(self);
      if (context !== snapshot.context) {
        epoch++; teamRequest++;
        observedKeys = null;
        publish({ self, context, team: { loading: canView(self) }, busy: false, msg: null, creation: null, issued: null });
      } else publish({ self });
      return true;
    } catch (error) {
      if (request === statusRequest) publish({ self: { ...snapshot.self, loading: false, ok: false, lastError: errorText(error) } });
      return false;
    }
  }
  const canView = (self) => Boolean(self.enrolled && !self.revoked && self.permissions?.includes('view'));
  async function refreshTeam() {
    if (!can('view')) return true;
    const generation = epoch, request = ++teamRequest;
    publish({ team: snapshot.team.ok ? snapshot.team : { loading: true } });
    try {
      const team = { ...checked(await transport.readTeam()), loading: false, stale: false };
      if (generation !== epoch || request !== teamRequest) return false;
      const issued = snapshot.issued;
      const keys = team.join?.keys;
      if (Array.isArray(keys)) { observedKeys = keys; keyVersion++; }
      const retained = !issued || !observedKeys || observedKeys.some((key) => key.id === issued.keyId
        && key.token === issued.token && activeKey(key));
      publish({ team, issued: retained ? issued : null }); return true;
    } catch (error) {
      if (generation === epoch && request === teamRequest) {
        publish({ team: { ...snapshot.team, loading: false, stale: true, error: errorText(error) } });
      }
      return false;
    }
  }
  const permissionFor = (action) => {
    if (['create-employee', 'grant-quota', 'set-policy', 'reconcile'].includes(action)) return 'members:write';
    if (['create-channel', 'update-channel', 'delete-channel'].includes(action)) return 'channels:write';
    if (['preview-price', 'set-price'].includes(action)) return 'pricing:write';
    if (action === 'price-curve') return 'view';
    return 'keys:write';
  };
  async function write(body, generation) {
    if (generation !== epoch) return { kind: 'stale' };
    if (!can(permissionFor(body.action))) return { kind: 'failed', error: '当前 Member 没有执行此操作的权限' };
    // A lost response to a key-invalidating write must not leave its old credential on display.
    if (['deactivate-gateway-key', 'delete-gateway-key', 'reissue-gateway-key'].includes(body.action)
      && snapshot.issued?.keyId === body.id) publish({ issued: null });
    try {
      const response = await transport.action(body);
      if (generation !== epoch) return { kind: 'stale' };
      // The host wraps CP errors without indicating whether a write committed before failing.
      return response.ok ? { kind: 'success', result: response.result } : { kind: 'uncertain', error: response.error || '操作失败' };
    } catch (error) {
      return generation === epoch ? { kind: 'uncertain', error: errorText(error) } : { kind: 'stale' };
    }
  }
  async function withWrite(work) {
    if (snapshot.busy) return null;
    const generation = epoch;
    publish({ busy: true, msg: null });
    try { return await work(generation); }
    finally { if (generation === epoch) publish({ busy: false }); }
  }
  async function finish(outcome, generation, okText) {
    if (generation !== epoch || outcome.kind === 'stale') return null;
    if (outcome.kind !== 'success') {
      if (outcome.kind === 'uncertain') await refreshTeam();
      if (generation === epoch) publish({ msg: { bad: true, text: outcome.kind === 'uncertain'
        ? `操作结果待核实：${outcome.error}；已尝试读取当前状态，请勿重复提交` : outcome.error } });
      return null;
    }
    const result = outcome.result;
    const text = result?.pending ? result.message || 'Gateway 吊销未完成，正在自动重试' : okText;
    publish({ msg: text ? { text } : null });
    const refreshed = await refreshTeam();
    if (generation !== epoch) return null;
    if (!refreshed) publish({ msg: { text: `${text || '操作成功'}；操作成功，数据刷新失败，请刷新查看` } });
    return result;
  }
  const execute = (body, okText) => withWrite(async (generation) => finish(await write(body, generation), generation, okText));
  async function issue(employee, generation, rebuild = false) {
    const version = keyVersion;
    const existing = snapshot.team.join?.keys?.find((key) => key.employee_id === employee.id);
    const body = rebuild && existing ? { action: 'reissue-gateway-key', id: existing.id }
      : { action: 'create-gateway-key', employeeId: employee.id };
    let outcome = await write(body, generation);
    if (generation !== epoch || outcome.kind === 'stale') return null;
    if (outcome.kind !== 'success') {
      const refreshed = await refreshTeam();
      if (generation !== epoch) return null;
      const keys = snapshot.team.join?.keys;
      const observed = refreshed && (Array.isArray(keys) ? keys : observedKeys)?.find((key) => key.employee_id === employee.id);
      if (Array.isArray(keys) && activeKey(observed) && (!rebuild || observed.id !== existing?.id)) outcome = { kind: 'success', result: { key: observed } };
      else if (observed && !activeKey(observed)) {
        publish({ issued: null, msg: { text: keyStateText(observed) } });
        return { pending: Boolean(observed.pending_action), blocked: !observed.pending_action };
      }
    }
    const result = await finish(outcome, generation, `${employee.username} 的密钥已签发`);
    if (generation !== epoch) return null;
    const currentKey = result?.key && (observedKeys && keyVersion > version
      ? observedKeys.find((key) => key.id === result.key.id && key.token === result.key.token)
      : result.key);
    if (activeKey(currentKey)) {
      deliver(employee, currentKey);
    } else if (result?.key?.token) {
      publish({ issued: null, msg: { text: '签发操作已完成，但当前密钥已变更或不可用，请查看密钥状态' } });
      return { ...result, key: null };
    }
    return result;
  }
  const issueKey = (employee, rebuild = false) => withWrite((generation) => issue(employee, generation, rebuild));
  const createMember = (input) => withWrite(async (generation) => {
    const username = normalizeMemberUsername(input.username);
    if (!username) { publish({ msg: { bad: true, text: '请输入包含 a-z、0-9、下划线或连字符的用户名' } }); return null; }
    let creation = snapshot.creation;
    if (creation?.username === username && ['key-pending', 'key-blocked'].includes(creation.phase)) {
      const refreshed = await refreshTeam();
      if (generation !== epoch) return null;
      const keys = snapshot.team.join?.keys;
      const key = refreshed && (Array.isArray(keys) ? keys : observedKeys)?.find((row) => row.employee_id === creation.employee.id);
      if (Array.isArray(keys) && activeKey(key)) {
        deliver(creation.employee, key);
        publish({ creation: { ...creation, phase: 'complete' }, msg: { text: '已读取有效 Join Key，请交付给成员' } });
        return { employee: creation.employee, key };
      }
      publish({ msg: { text: refreshed ? activeKey(key) ? '密钥状态暂不可读取，请稍后核实' : keyStateText(key) : '数据刷新失败，密钥状态待核实' } });
      return null;
    }
    if (creation?.username === username && creation.phase === 'uncertain') {
      await refreshTeam();
      if (generation === epoch) publish({ msg: { bad: true, text: '创建结果待核实；Member 记录存在不能证明 Gateway 配置完成，请勿重复提交' } });
      return null;
    }
    if (creation?.username !== username || creation.phase !== 'key-failed') {
      const outcome = await write({ action: 'create-employee', ...input, username }, generation);
      if (generation !== epoch || outcome.kind === 'stale') return null;
      if (outcome.kind !== 'success') {
        const refreshed = await refreshTeam();
        if (generation !== epoch) return null;
        const employee = refreshed && snapshot.team.employees?.find((row) => row.username === username);
        if (employee || outcome.kind === 'uncertain') {
          publish({ creation: { phase: 'uncertain', username, input: { ...input, username }, employee: employee || null } });
          return finish({ kind: 'uncertain', error: `${outcome.error}；创建流程是否全部完成需要核实` }, generation);
        }
        return finish(outcome, generation);
      }
      creation = { phase: 'created', username, input: { ...input, username }, employee: outcome.result.employee };
      publish({ creation });
      await refreshTeam();
      if (generation !== epoch) return null;
    }
    if (!can('keys:write')) {
      publish({ creation: { ...creation, phase: 'created' }, msg: { text: `Member 已创建；请由有管密钥权限的管理员签发 Join Key${snapshot.team.stale ? '；数据刷新失败，请刷新查看' : ''}` } });
      return { employee: creation.employee };
    }
    const result = await issue(creation.employee, generation);
    if (generation !== epoch) return null;
    const phase = result?.key?.token ? 'complete' : result?.pending ? 'key-pending' : result?.blocked ? 'key-blocked' : 'key-failed';
    publish({ creation: { ...creation, phase } });
    if (phase === 'key-failed') publish({ msg: { bad: true, text: `Member 已创建，密钥尚未交付：${snapshot.msg?.text || '签发未完成'}；可以继续签发` } });
    return result?.key?.token ? { employee: creation.employee, key: result.key } : null;
  });
  const setMessage = (msg) => publish({ msg: msg && snapshot.team.stale && !msg.bad
    ? { ...msg, text: `${msg.text}；数据刷新失败，请刷新查看` } : msg });
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    refreshSelf, refreshTeam, execute, setMessage, createMember, issueKey,
    dismissIssued: () => publish({ issued: null }),
    dispose: () => {
      epoch++; statusRequest++; teamRequest++;
      observedKeys = null;
      publish({ team: { loading: false }, busy: false, msg: null, creation: null, issued: null });
      listeners.clear();
    },
  };
}

window.__ModuleLoader__.load({
  id: 'dsh-fleet-agent',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    // 团队设置分区 id：settings.section 与 settings.section.icon 使用同一个 id
    const PANEL_ID = 'dshfleet';

    const CSS = `
@font-face{font-family:'Fleet Satoshi';src:url('/api/dsh-fleet/assets/satoshi-400.woff2') format('woff2');font-weight:400;font-display:swap}
@font-face{font-family:'Fleet Satoshi';src:url('/api/dsh-fleet/assets/satoshi-500.woff2') format('woff2');font-weight:500;font-display:swap}
@font-face{font-family:'Fleet Satoshi';src:url('/api/dsh-fleet/assets/satoshi-700.woff2') format('woff2');font-weight:700;font-display:swap}
.fl-root{position:relative;isolation:isolate;container-type:inline-size;height:100%;min-height:0;overflow:hidden;font:13px/1.6 'Fleet Satoshi','PingFang SC',system-ui,sans-serif;color:var(--fleet-ink);background:var(--fleet-bg);-webkit-font-smoothing:antialiased;
--fleet-bg:#f6f7f0;--fleet-ink:#252a21;--glass:#fff;--glass-2:#f1f3e7;--glass-3:#fff;--stroke:#cdd4bd;--stroke-2:#dce1d0;--ink-2:#515c44;--ink-3:#616b54;--track:#e2e7d5;--accent:#34452a;--yellow:#e4ee72;--ok:#426a2d;--warn:#88611e;--bad:#a94235;--teal:#4a8084;--violet:#776793;--shadow:0 6px 20px #25301816;--shadow-lift:0 12px 32px #25301826;--r:16px;--nav-bg:#22271f;--nav-ink:#f1f4e9;--nav-muted:#c9d2bd;--nav-stroke:#454e3b;--nav-hover:#38412f;--nav-active-ink:#252c1f;--focus:#879a42;--scroll:#aeb6a1;color-scheme:light}
.fl-root[data-theme=dark]{--fleet-bg:#1c211a;--fleet-ink:#eef2e6;--glass:#252c22;--glass-2:#2f3829;--glass-3:#333f2d;--stroke:#55634a;--stroke-2:#414b37;--ink-2:#cad3be;--ink-3:#b0bba2;--track:#394530;--accent:#d5e970;--ok:#b2d99a;--warn:#edc979;--bad:#f7a08e;--focus:#d5e970;--scroll:#77866a;color-scheme:dark}

.fl-root[data-theme=cloud]{--fleet-bg:#f7f9fc;--fleet-ink:#26384b;--glass:#fff;--glass-2:#edf2f7;--glass-3:#fff;--stroke:#becddd;--stroke-2:#d9e2ec;--ink-2:#486079;--ink-3:#536b82;--track:#dce6f0;--accent:#365f85;--yellow:#dce8f4;--primary-bg:#dce8f4;--primary-ink:#25486b;--ok:#3c6b4e;--warn:#865f21;--bad:#a3423c;--nav-bg:#eef3f8;--nav-ink:#26384b;--nav-muted:#4d657d;--nav-stroke:#d3dfeb;--nav-hover:#e1eaf4;--nav-active-ink:#25486b;--brand-color:#446584;--focus:#31658e;--scroll:#a6bacd;--shadow:0 6px 20px #365f8510;--shadow-lift:0 12px 32px #365f851c;color-scheme:light}
.fl-root[data-theme=cloud] .fl-studio{color:var(--fleet-ink);background:var(--glass-2)}.fl-root[data-theme=cloud] .fl-studio:before{background:linear-gradient(#ffffffd9,#edf3f9ee),url('/api/dsh-fleet/assets/team.jpg') center/cover}
.fl-root[data-theme=ocean]{--fleet-bg:#f2f6fa;--fleet-ink:#20394f;--glass:#fff;--glass-2:#e8f0f6;--glass-3:#fff;--stroke:#b9cbd8;--stroke-2:#d4e0e9;--ink-2:#466176;--ink-3:#536d81;--track:#d5e3ee;--accent:#285f88;--yellow:#b4daf5;--ok:#346748;--warn:#89611e;--bad:#a53d3c;--nav-bg:#182e42;--nav-ink:#f0f6fb;--nav-muted:#bccedc;--nav-stroke:#3a5267;--nav-hover:#2b465d;--nav-active-ink:#193c59;--focus:#2875a9;--scroll:#9bb1c4}
.fl-root[data-theme=paper]{--fleet-bg:#f8f2e9;--fleet-ink:#40332a;--glass:#fffcf6;--glass-2:#f0e6d8;--glass-3:#fffcf6;--stroke:#d3bfaa;--stroke-2:#e5d7c6;--ink-2:#6b5442;--ink-3:#77604e;--track:#e8d8c5;--accent:#855336;--yellow:#ecd0a5;--ok:#4e693a;--warn:#835b21;--bad:#a34235;--nav-bg:#342a24;--nav-ink:#fcf4e9;--nav-muted:#d9c5b1;--nav-stroke:#605044;--nav-hover:#4e3f33;--nav-active-ink:#493222;--focus:#9b6540;--scroll:#bba38b}
.fl-root *{box-sizing:border-box;scrollbar-width:thin;scrollbar-color:var(--scroll) transparent}.fl-root [hidden]{display:none!important}.fl-root button,.fl-root input,.fl-root select,.fl-root textarea{font:inherit}.fl-root button{cursor:pointer}.fl-root :is(button,a,input,select,textarea,summary):focus-visible{outline:3px solid var(--focus);outline-offset:3px}.fl-root ::selection{background:var(--yellow);color:var(--nav-active-ink)}.fl-root input,.fl-root textarea{caret-color:var(--accent)}.fl-root ::placeholder{color:var(--ink-3)}
.fl-layout{display:flex;flex-direction:column;height:100%;min-height:0}.fl-sidebar{display:flex;flex-direction:column;min-height:0;overflow:hidden;padding:24px 16px;background:var(--nav-bg);color:var(--nav-ink);z-index:30}.fl-brand{display:flex;align-items:center;gap:10px;font-size:33px;font-weight:700;letter-spacing:-.03em;margin:0 10px 30px}.fl-brand svg{color:var(--brand-color,var(--yellow))}.fl-brand em{font-style:normal;color:var(--brand-color,var(--yellow))}.fl-team-name{padding:0 10px 22px;margin-bottom:20px;border-bottom:1px solid var(--nav-stroke)}.fl-team-name strong{display:block;font-size:13px;overflow-wrap:anywhere}.fl-team-name small{font-size:12px;color:var(--nav-muted)}.fl-nav{display:flex;flex-direction:column;gap:6px;overflow:auto;min-height:0;padding:3px; margin:0 -3px}.fl-nav button{display:flex;align-items:center;gap:11px;padding:12px 11px;border:0;background:none;color:var(--nav-muted);text-align:left;border-radius:9px;min-height:44px;font-size:13px}.fl-nav button:hover{background:var(--nav-hover);color:var(--nav-ink)}.fl-nav button[aria-current=page]{color:var(--nav-active-ink);background:var(--yellow);font-weight:700}.fl-nav svg{flex-shrink:0}.fl-sidebar-foot{margin-top:auto;padding:20px 10px 0;color:var(--nav-muted);flex-shrink:0;font-size:12px}.fl-identity{display:flex;align-items:center;gap:10px;border-top:1px solid var(--nav-stroke);padding-top:16px;margin-top:16px}.fl-identity strong{display:block;color:var(--nav-ink);font-size:13px;overflow-wrap:anywhere}.fl-workspace{min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain}.fl-topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:18px 28px;border-bottom:1px solid var(--stroke-2);background:var(--fleet-bg);min-height:70px}.fl-crumb{display:flex;align-items:center;gap:12px;color:var(--ink-3);font-size:12px}.fl-crumb strong{color:var(--fleet-ink)}.fl-menu,.fl-nav-close,.fl-nav-backdrop{display:none}.fl-topnav{display:flex;align-items:center;gap:2px;overflow-x:auto;padding:0 28px;border-bottom:1px solid var(--stroke-2);background:var(--fleet-bg);z-index:19}.fl-topnav button{display:inline-flex;align-items:center;gap:7px;border:0;border-bottom:2px solid transparent;background:none;color:var(--ink-3);padding:10px 12px;min-height:44px;font-size:13px;white-space:nowrap}.fl-topnav button:hover{background:var(--glass-2);color:var(--fleet-ink)}.fl-topnav button[aria-current=page]{color:var(--fleet-ink);border-bottom-color:var(--accent);font-weight:700}.fl-connection{display:inline-flex;align-items:center;gap:7px;color:var(--ink-3);font-size:12px;white-space:nowrap}.fl-top-user{color:var(--fleet-ink);font-weight:500;max-width:180px;overflow:hidden;text-overflow:ellipsis}.fl-inner{max-width:1300px;margin:0 auto;padding:36px 28px 64px}.fl-head{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;flex-wrap:wrap;margin-bottom:28px}.fl-title{font-size:32px;font-weight:700;letter-spacing:-.03em;line-height:1.2;margin:0}.fl-home-title{font-size:42px;line-height:1.2}.fl-sub{color:var(--ink-2);font-size:13px;margin-top:10px}.fl-footnote{display:flex;gap:16px;padding-top:26px;margin-top:44px;border-top:1px solid var(--stroke-2);color:var(--ink-3);font-size:12px}.fl-footnote strong{color:var(--fleet-ink)}
.fl-card{background:var(--glass);border:1px solid var(--stroke-2);border-radius:var(--r);padding:24px;margin-bottom:20px;min-width:0}.fl-card-h{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:20px}.fl-card-t{margin:0;font-size:17px;font-weight:700;letter-spacing:-.02em}.fl-card-s{display:block;font-size:12px;color:var(--ink-3);font-weight:400;margin-top:4px}.fl-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:0;margin-bottom:24px;border:1px solid var(--stroke-2);border-radius:14px;overflow:hidden;background:var(--glass-2)}.fl-stats:where(:has(>.fl-stat:nth-child(3):last-child)){grid-template-columns:repeat(3,minmax(0,1fr))}.fl-stats:where(:has(>.fl-stat:nth-child(2):last-child)){grid-template-columns:repeat(2,minmax(0,1fr))}.fl-stat{position:relative;min-width:0;padding:20px;border-right:1px solid var(--stroke-2)}.fl-stat:last-child{border:0}.fl-stat-k{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--ink-2)}.fl-stat-v{font-size:28px;font-weight:700;letter-spacing:-.025em;margin-top:10px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.fl-stat-sub{font-size:12px;color:var(--ink-3);margin-top:7px}.fl-stat.has-spark{padding-bottom:34px}.fl-spark{position:absolute;left:0;right:0;bottom:0;height:30px;pointer-events:none}.fl-dot{width:8px;height:8px;display:inline-block;border-radius:50%;flex:none}
.fl-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--stroke);background:var(--glass);color:var(--fleet-ink);padding:9px 14px;border-radius:8px;min-height:40px;font-size:13px;font-weight:500;text-decoration:none;transition:background .15s}.fl-btn:hover:not(:disabled){background:var(--glass-2)}.fl-btn:disabled{opacity:.5;cursor:not-allowed}.fl-btn-primary{color:var(--primary-ink,var(--fleet-bg));background:var(--primary-bg,var(--accent));border-color:var(--primary-bg,var(--accent))}.fl-btn-primary:hover:not(:disabled){background:var(--primary-bg,var(--accent));filter:brightness(1.12)}.fl-btn-danger{color:var(--bad);border-color:var(--bad)}.fl-btn-sm{font-size:12px;padding:6px 10px;min-height:34px}.fl-in,.fl-sel,.fl-ta{border:1px solid var(--stroke);background:var(--glass);color:var(--fleet-ink);padding:9px 11px;border-radius:8px;min-width:0;max-width:100%;min-height:40px;font-size:13px}.fl-ta{width:100%;min-height:80px;resize:vertical}.fl-table-wrap{max-width:100%;overflow:auto}.fl-card:has(>.fl-table){overflow:auto}.fl-table{width:100%;border-collapse:collapse;font-size:13px;white-space:nowrap;font-variant-numeric:tabular-nums}.fl-table th{text-align:left;font-weight:500;color:var(--ink-2);font-size:12px;padding:12px 18px 12px 0;border-bottom:1px solid var(--stroke-2)}.fl-table td{padding:15px 18px 15px 0;border-bottom:1px solid var(--stroke-2);vertical-align:middle}.fl-table tbody tr:last-child td{border-bottom:0}.fl-table .num{text-align:right}.fl-table .tight{white-space:nowrap}.fl-pill{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--stroke);padding:3px 8px;border-radius:6px;font-size:12px;white-space:nowrap}.fl-ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 8%,var(--glass))}.fl-warn{color:var(--warn);background:color-mix(in srgb,var(--warn) 9%,var(--glass))}.fl-bad{color:var(--bad);background:color-mix(in srgb,var(--bad) 8%,var(--glass))}.fl-neutral{background:var(--glass-2);color:var(--ink-2)}
.fl-seg{display:flex;align-items:center;gap:22px;flex-wrap:wrap;margin-bottom:24px;border-bottom:1px solid var(--stroke-2)}.fl-seg-btn{border:0;border-bottom:2px solid transparent;background:none;color:var(--ink-3);padding:11px 2px;font-size:13px;min-height:44px}.fl-seg-btn[aria-selected=true]{border-bottom-color:var(--accent);color:var(--fleet-ink);font-weight:700}.fl-rows{display:flex;flex-direction:column}.fl-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:13px 0;border-bottom:1px solid var(--stroke-2)}.fl-row:last-child{border-bottom:0}.fl-k{color:var(--ink-3);font-size:13px;flex-shrink:0}.fl-v{text-align:right;min-width:0;overflow-wrap:anywhere}.fl-dim{color:var(--ink-3)}.fl-mono{font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}.fl-empty{padding:28px 8px;color:var(--ink-3);text-align:center;font-size:13px}.fl-note{border:1px solid var(--stroke);padding:12px 16px;border-radius:10px;margin:14px 0;font-size:13px}.fl-note-ok{color:var(--ok);background:color-mix(in srgb,var(--ok) 7%,var(--glass))}.fl-note-bad{color:var(--bad);background:color-mix(in srgb,var(--bad) 7%,var(--glass))}.fl-done{color:var(--ok)}.fl-sub-card{background:var(--glass-2);border:1px solid var(--stroke-2);padding:18px;border-radius:12px;margin-top:16px}.fl-toolbar,.fl-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:16px}.fl-actions{margin-top:14px;margin-bottom:0}.fl-inline{display:inline-flex;gap:7px;align-items:center;font-size:12px;color:var(--ink-2)}.fl-form{display:grid;grid-template-columns:auto 1fr auto 1fr;gap:14px;align-items:center}.fl-form label,.fl-field label{font-size:13px;color:var(--ink-2)}.fl-field{display:flex;flex-direction:column;gap:7px}.fl-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:20px}.fl-perms{display:flex;flex-wrap:wrap;gap:12px 16px}.fl-perm{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--ink-3);cursor:pointer}.fl-perm[data-on="1"]{color:var(--fleet-ink)}.fl-perm[data-locked="1"]{opacity:.65;cursor:default}.fl-root input[type=checkbox]{accent-color:var(--accent);width:17px;height:17px}.fl-spin{display:inline-block;width:13px;height:13px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:flSpin .7s linear infinite}@keyframes flSpin{to{transform:rotate(360deg)}}
.fl-chart{position:relative;width:100%}.fl-chart svg{display:block;width:100%;overflow:visible}.fl-tip{position:absolute;transform:translate(-50%,-100%);background:var(--glass-3);border:1px solid var(--stroke);border-radius:8px;padding:8px 11px;box-shadow:var(--shadow);font-size:12px;white-space:nowrap;z-index:3;pointer-events:none}.fl-tip-t{color:var(--ink-3)}.fl-tip-v{font-weight:700}.fl-grid{stroke:var(--stroke-2);stroke-width:1}.fl-axis{fill:var(--ink-3);font-size:11px}.fl-legend{display:flex;gap:16px;flex-wrap:wrap;align-items:center;font-size:12px;color:var(--ink-2);margin-top:14px}.fl-legend span{display:inline-flex;align-items:center}.fl-donut-wrap{display:flex;align-items:center;gap:22px;flex-wrap:wrap}.fl-ranks{display:flex;flex-direction:column;gap:13px}.fl-rank{display:grid;grid-template-columns:minmax(80px,24%) 1fr auto;gap:12px;align-items:center;font-size:12px}.fl-rank-l{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.fl-rank-bar{height:8px;position:relative;border-radius:5px;background:var(--track)}.fl-rank-bar>i{display:block;height:100%;border-radius:5px}.fl-rank-cap{position:absolute;top:-3px;bottom:-3px;width:2px;background:var(--ink-3)}.fl-rank-v{font-variant-numeric:tabular-nums;white-space:nowrap}.fl-ring{position:relative;display:grid;place-items:center;flex:none}.fl-ring-c{position:absolute;text-align:center;line-height:1.3}.fl-ring-v{font-size:17px;font-weight:700}.fl-ring-k{font-size:12px;color:var(--ink-3);margin-top:4px}.fl-stack{display:flex;height:8px;border-radius:5px;overflow:hidden;background:var(--track)}.fl-stack>i{display:block;height:100%}
.fl-dd{position:relative;display:inline-block;min-width:min(272px,100%)}.fl-dd-btn{display:flex;gap:10px;align-items:center;justify-content:space-between;width:100%;min-height:40px;padding:9px 11px;background:var(--glass);border:1px solid var(--stroke);border-radius:8px;color:var(--fleet-ink);text-align:left}.fl-dd-val{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.fl-dd-val-empty{color:var(--ink-3)}.fl-dd-caret{opacity:.65;flex:none}.fl-dd-btn[aria-expanded=true] .fl-dd-caret{transform:rotate(180deg)}.fl-dd-panel{position:absolute;z-index:40;left:0;right:0;top:calc(100% + 6px);max-height:320px;overflow:auto;background:var(--glass-3);border:1px solid var(--stroke);border-radius:10px;box-shadow:var(--shadow-lift);padding:6px}.fl-dd-panel-up{top:auto;bottom:calc(100% + 6px)}.fl-dd-search{position:sticky;top:-6px;z-index:1;background:var(--glass-3);padding:3px 2px 7px;border-bottom:1px solid var(--stroke-2)}.fl-dd-group{color:var(--ink-3);font-size:12px;padding:8px}.fl-dd-item{display:flex;align-items:center;gap:8px;padding:8px;border-radius:6px;font-size:13px;cursor:pointer}.fl-dd-item:hover,.fl-dd-item[data-on="1"]{background:var(--glass-2)}.fl-dd-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.fl-dd-tag{font-size:12px;color:var(--ink-3);margin-left:auto}.fl-picker{margin-top:14px;border:1px solid var(--stroke-2);background:var(--glass-2);border-radius:10px;padding:14px}.fl-picker-h{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px;color:var(--ink-3);font-size:12px}.fl-picker-list{max-height:200px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px}.fl-picker-row{display:flex;align-items:center;gap:7px;padding:7px;border-radius:6px;cursor:pointer;font-size:13px;min-width:0}.fl-picker-row[data-on="1"]{background:var(--glass-3);color:var(--accent)}.fl-picker-row input{margin:0;flex:none}.fl-picker-id{margin-left:auto;flex:0 1 46%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;font-size:11px;color:var(--ink-3)}.fl-endpoint{font:12px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink-3);margin-top:12px;overflow-wrap:anywhere}
#fl-create-member{scroll-margin-top:90px}.fl-issued{border-radius:12px;border:1px solid var(--stroke);background:var(--glass-2);padding:20px;margin-bottom:20px}.fl-issued-h{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:14px;font-weight:700;margin-bottom:12px}.fl-issued-token{font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;user-select:all}.fl-issued-cmd{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px;margin-top:12px;background:var(--glass);border-radius:8px;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}.fl-issued-hint{font-size:12px;color:var(--ink-3);margin-top:12px}
.fl-focus-grid{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:22px;margin-bottom:44px;align-items:stretch}.fl-focus-grid>.fl-card{margin:0}.fl-queue-row{display:flex;gap:14px;align-items:center;border-bottom:1px solid var(--stroke-2);padding:18px 0}.fl-queue-row:last-child{border-bottom:0}.fl-queue-row>div{flex:1;min-width:0}.fl-queue-row strong{display:block;font-size:14px}.fl-queue-row p{margin:5px 0 0;font-size:12px;color:var(--ink-2)}.fl-task-icon{display:grid;place-items:center;border-radius:8px;background:var(--glass-2);padding:9px;color:var(--accent)}.fl-studio{display:flex;flex-direction:column;align-items:flex-start;justify-content:flex-end;position:relative;isolation:isolate;overflow:hidden;border-radius:16px;color:#fff;background:#273024;min-height:300px;padding:24px}.fl-studio:before{content:'';position:absolute;inset:0;background:linear-gradient(#1e2b2150,#182417ed),url('/api/dsh-fleet/assets/team.jpg') center/cover;z-index:-1}.fl-studio h2{font-size:27px;line-height:1.3;margin:0 0 22px;font-weight:700}.fl-studio .fl-btn{background:var(--yellow);color:var(--nav-active-ink);border-color:var(--yellow)}.fl-section-heading{font-size:23px;line-height:1.4;margin:0 0 18px;font-weight:700;letter-spacing:-.02em}.fl-sort-row{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--stroke-2)}.fl-sort-row>span{flex:1}.fl-settings-field{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid var(--stroke-2)}.fl-settings-field label{font-size:13px}.fl-settings-field select{max-width:60%}
@container(max-width:850px){.fl-layout{grid-template-columns:190px minmax(0,1fr)}.fl-sidebar{padding:24px 12px}.fl-inner{padding:28px 22px 56px}.fl-topbar{padding:16px 22px}.fl-focus-grid{grid-template-columns:1fr}.fl-studio{min-height:190px}.fl-studio h2{font-size:25px}.fl-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.fl-stat{border-bottom:1px solid var(--stroke-2)}.fl-stat:nth-child(2n){border-right:0}.fl-stat:last-child:nth-child(odd){grid-column:1/-1}.fl-form{grid-template-columns:auto 1fr}}
@container(max-width:640px){.fl-layout{display:flex}.fl-sidebar{display:none;position:absolute;inset:0 auto 0 0;width:240px;z-index:50}.fl-nav-open .fl-sidebar{display:flex}.fl-nav-open .fl-nav-backdrop{display:block;position:absolute;inset:0;background:#1e281c80;z-index:45;border:0}.fl-menu,.fl-nav-close{display:inline-flex;align-items:center;justify-content:center;border:0;background:none;color:inherit;padding:6px;min-height:36px;min-width:36px}.fl-nav-close{position:absolute;right:12px;top:20px}.fl-workspace{height:100%}.fl-inner{padding:26px 18px 48px}.fl-topbar{padding:14px 18px}.fl-topbar .fl-inline{display:none}.fl-title{font-size:28px}.fl-home-title{font-size:36px}.fl-card{padding:20px}.fl-focus-grid{gap:18px}.fl-queue-row{flex-wrap:wrap}.fl-queue-row .fl-btn{margin-left:48px}.fl-queue-row>div{min-width:150px}.fl-stat{padding:16px}.fl-stat-v{font-size:24px}.fl-grid-2{grid-template-columns:1fr}.fl-form{grid-template-columns:1fr}.fl-row{align-items:flex-start}.fl-crumb{gap:8px}.fl-settings-field{align-items:flex-start;flex-wrap:wrap}.fl-settings-field select{max-width:100%}}

.fl-dialog{width:min(600px,calc(100vw - 32px));max-height:calc(100dvh - 40px);overflow:auto;overscroll-behavior:contain;margin:auto;padding:26px;border:1px solid var(--stroke);border-radius:16px;color:var(--fleet-ink);background:var(--glass);box-shadow:0 20px 70px #111b1638}.fl-dialog::backdrop{background:#14201685}.fl-dialog-head{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;margin-bottom:22px}.fl-dialog-head h2{margin:0;font-size:23px;font-weight:700;letter-spacing:-.02em}.fl-dialog-head p{margin:7px 0 0;color:var(--ink-3);font-size:13px}.fl-dialog-head>.fl-btn{flex-shrink:0}.fl-dialog-foot{display:flex;justify-content:flex-end;margin-top:24px;padding-top:18px;border-top:1px solid var(--stroke-2)}.fl-key-notice{margin:16px 0;padding:12px 14px;border-radius:8px;background:var(--glass-2);color:var(--ink-2);font-size:13px}.fl-key-actions{margin-top:14px}.fl-key-action{display:flex;align-items:center;justify-content:space-between;gap:22px;padding:17px 0;border-bottom:1px solid var(--stroke-2)}.fl-key-action>div{min-width:0;flex:1}.fl-key-action strong{font-size:14px;font-weight:700}.fl-key-action p{margin:5px 0 0;font-size:13px;line-height:1.65;color:var(--ink-2)}.fl-key-action>.fl-btn{flex-shrink:0;min-width:78px}.fl-key-reveal{padding:15px;border:1px solid var(--stroke);border-radius:10px;background:var(--glass-2);margin:14px 0}.fl-key-reveal code{display:block;overflow-wrap:anywhere;white-space:normal;font-size:12px;user-select:all;margin-bottom:12px}.fl-key-confirm{background:color-mix(in srgb,var(--bad) 7%,var(--glass));border:1px solid var(--bad);border-radius:10px;padding:16px;margin-top:18px}.fl-key-confirm strong{font-size:14px}.fl-key-confirm p{font-size:13px;color:var(--ink-2);margin:8px 0}.fl-dialog .fl-issued{margin-top:18px}.fl-issued-row{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap}.fl-issued-k{font-size:12px;color:var(--ink-3)}.fl-issued-v{font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;word-break:break-all;min-width:0;flex:1 1 100%;user-select:all}
@media(max-width:480px){.fl-dialog{padding:20px;max-height:calc(100dvh - 24px)}.fl-dialog-head h2{font-size:21px}.fl-key-action{gap:12px;align-items:flex-start;flex-wrap:wrap}.fl-key-action>div{flex-basis:100%}.fl-key-action>.fl-btn{min-height:38px}.fl-dialog-head{gap:10px}}

.fl-sidebar-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:24px;flex-shrink:0}.fl-sidebar-head .fl-brand{margin:0 0 0 8px;font-size:28px;gap:8px}.fl-collapse{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:32px;height:36px;padding:0;border:0;border-radius:7px;background:none;color:var(--nav-muted)}.fl-collapse:hover{background:var(--nav-hover);color:var(--nav-ink)}.fl-avatar{display:grid;place-items:center;width:34px;height:34px;flex-shrink:0;border-radius:50%;background:var(--yellow);color:var(--nav-active-ink);font-size:14px;font-weight:700;user-select:none}.fl-identity-copy{min-width:0}.fl-identity-copy small{font-size:12px}.fl-theme-options{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}.fl-theme-option{position:relative;display:flex;flex-direction:column;gap:12px;cursor:pointer;border:1px solid var(--stroke);border-radius:12px;padding:12px;min-width:0}.fl-theme-option:has(input:checked){outline:2px solid var(--accent);outline-offset:2px}.fl-theme-option:hover{background:var(--glass-2)}.fl-theme-preview{display:flex;height:94px;border-radius:6px;overflow:hidden;background:var(--preview-bg);border:1px solid var(--preview-stroke)}.fl-theme-preview aside{width:28%;padding:13px 8px;background:var(--preview-nav);display:flex;flex-direction:column;gap:9px}.fl-theme-preview aside i{height:5px;background:var(--preview-accent);border-radius:2px}.fl-theme-preview aside i+ i{opacity:.35}.fl-theme-preview>div{flex:1;padding:14px 12px}.fl-theme-preview b{display:block;width:65%;height:6px;background:var(--preview-ink);margin-bottom:12px;border-radius:2px}.fl-theme-preview section{height:37px;background:var(--preview-card);border:1px solid var(--preview-stroke);border-radius:4px}.fl-theme-label{display:flex;align-items:center;gap:9px;font-weight:700}.fl-theme-label input{width:16px;height:16px;margin:0;accent-color:var(--accent)}.fl-theme-option small{color:var(--ink-3);font-size:12px;margin-left:25px}.fl-appearance-hint{margin:20px 0 0;color:var(--ink-3);font-size:12px}.fl-layout{transition:grid-template-columns .2s cubic-bezier(.16,1,.3,1)}
@container(max-width:850px){.fl-theme-options{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container(min-width:641px){.fl-collapsed .fl-layout{grid-template-columns:72px minmax(0,1fr)}.fl-collapsed .fl-sidebar{padding:24px 12px}.fl-collapsed .fl-sidebar-head{justify-content:center;flex-direction:column;gap:14px}.fl-collapsed .fl-brand{margin:0}.fl-collapsed .fl-brand span,.fl-collapsed .fl-team-name,.fl-collapsed .fl-nav button span,.fl-collapsed .fl-connection-label,.fl-collapsed .fl-identity-copy{display:none}.fl-collapsed .fl-nav button{justify-content:center;padding:12px 0}.fl-collapsed .fl-sidebar-foot{padding:20px 0 0}.fl-collapsed .fl-identity{justify-content:center;margin-top:0}}
@container(max-width:640px){.fl-collapse{display:none}.fl-sidebar-head{padding-right:28px}.fl-sidebar-head .fl-brand{font-size:28px}.fl-theme-options{grid-template-columns:1fr 1fr;gap:12px}.fl-theme-option{padding:10px}.fl-theme-option small{margin-left:0}.fl-theme-preview{height:82px}.fl-theme-preview>div{padding:13px 8px}}
.fl-role-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;flex-wrap:wrap;margin-bottom:20px}.fl-role-heading h2{margin:0;font-size:20px;line-height:1.4}.fl-role-heading p{margin:6px 0 0;color:var(--ink-2);font-size:13px}.fl-role-summary{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-top:10px;color:var(--ink-3);font-size:12px;font-variant-numeric:tabular-nums}.fl-role-summary strong{color:var(--fleet-ink);font-weight:700}.fl-role-create{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap;padding:18px 0;margin-bottom:20px;border-top:1px solid var(--stroke-2);border-bottom:1px solid var(--stroke-2)}.fl-role-create .fl-field{flex:1;min-width:min(220px,100%)}.fl-role-create .fl-field small{color:var(--ink-3);font-size:12px}.fl-role-layout{display:grid;grid-template-columns:232px minmax(0,1fr);background:var(--glass);border:1px solid var(--stroke-2);border-radius:var(--r);margin-bottom:20px;min-width:0}.fl-role-nav{padding:20px 12px;background:var(--glass-2);border-right:1px solid var(--stroke-2);border-radius:var(--r) 0 0 var(--r);min-width:0}.fl-role-nav h3{margin:0 10px 10px;color:var(--ink-2);font-size:12px;font-weight:500}.fl-role-nav section+section{margin-top:24px}.fl-role-list{display:flex;flex-direction:column;gap:4px}.fl-role-option{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:12px 10px;border:1px solid transparent;border-radius:8px;text-align:left;background:transparent;color:var(--fleet-ink);min-height:64px;transition:background .15s}.fl-role-option:hover{background:var(--glass)}.fl-role-option[aria-current=true]{background:var(--glass);border-color:var(--stroke);color:var(--accent)}.fl-role-option>span:first-child{min-width:0}.fl-role-option strong{display:block;overflow-wrap:anywhere;font-size:14px;font-weight:500}.fl-role-option[aria-current=true] strong{font-weight:700}.fl-role-option small{display:block;margin-top:3px;color:var(--ink-3);font-size:12px;font-variant-numeric:tabular-nums}.fl-role-option svg{flex-shrink:0}.fl-role-picker{display:none;margin-bottom:18px}.fl-role-detail{min-width:0;padding:24px}.fl-role-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}.fl-role-detail-title{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}.fl-role-detail-title h3{font-size:22px;line-height:1.4;margin:0;overflow-wrap:anywhere}.fl-role-detail-meta{color:var(--ink-2);font-size:12px;margin:8px 0 0;font-variant-numeric:tabular-nums}.fl-role-tabs{margin:20px 0 0}.fl-role-notice{display:flex;align-items:flex-start;gap:8px;padding:12px 0;color:var(--ink-2);font-size:12px;line-height:1.7}.fl-role-notice svg{flex-shrink:0;margin-top:2px}.fl-role-notice p{margin:0}.fl-role-permissions{min-width:0}.fl-role-permission-section{margin:16px 0 0;padding:0;border:0;min-width:0}.fl-role-permission-section legend{padding:0;font-size:13px;font-weight:700;color:var(--fleet-ink);margin-bottom:2px}.fl-role-permission-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 24px}.fl-role-permission{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0;border-bottom:1px solid var(--stroke-2);min-width:0;cursor:pointer}.fl-role-permission:last-child:nth-child(odd){grid-column:1/-1}.fl-role-permission[data-locked=true]{cursor:default}.fl-role-permission>span:first-child{min-width:0}.fl-role-permission strong{display:block;font-size:13px;font-weight:500}.fl-role-permission small{display:block;color:var(--ink-3);font-size:12px;line-height:1.6;margin-top:4px;overflow-wrap:anywhere}.fl-role-permission input{margin:0;flex-shrink:0}.fl-role-permission:has(input:enabled):hover strong{color:var(--accent)}.fl-role-permission-state{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;font-size:12px;color:var(--ink-3);flex-shrink:0}.fl-role-permission-state[data-on=true]{color:var(--ok)}.fl-role-delete-confirm{display:flex;align-items:center;gap:10px;flex-wrap:wrap;border-top:1px solid var(--stroke-2);padding:14px 0;color:var(--bad);font-size:13px}.fl-role-members{margin-top:12px}.fl-role-members .fl-table{white-space:normal}.fl-role-members .fl-table td{overflow-wrap:anywhere}.fl-role-members .fl-table td:first-child{min-width:120px}.fl-role-members .fl-table td:last-child{min-width:180px}.fl-role-empty{padding:40px 16px;text-align:center;color:var(--ink-2)}.fl-role-empty strong{display:block;color:var(--fleet-ink);font-size:15px}.fl-role-empty p{margin:8px auto 0;max-width:48ch;font-size:13px}.fl-role-keys{border:1px solid var(--stroke-2);border-radius:var(--r);background:var(--glass);padding:0 24px;min-width:0}.fl-role-keys>summary{display:flex;align-items:center;gap:14px;padding:20px 0;cursor:pointer;list-style:none}.fl-role-keys>summary::-webkit-details-marker{display:none}.fl-role-keys>summary>span{flex:1;min-width:0}.fl-role-keys>summary strong{font-size:14px;font-weight:700}.fl-role-keys>summary small{display:block;color:var(--ink-3);font-size:12px;margin-top:3px}.fl-role-keys>summary svg{transition:transform .15s;flex-shrink:0}.fl-role-keys[open]>summary svg{transform:rotate(180deg)}.fl-role-keys>.fl-card{border:0;border-radius:0;padding:0 0 20px;margin:0}.fl-role-keys .fl-card-h{display:none}
@container(max-width:1050px){.fl-role-layout{grid-template-columns:minmax(0,1fr)}.fl-role-nav{display:none}.fl-role-picker{display:flex}.fl-role-picker select{width:100%}}
@container(max-width:640px){.fl-role-detail{padding:20px}.fl-role-permission-grid{grid-template-columns:minmax(0,1fr)}.fl-role-permission:last-child:nth-child(odd){grid-column:auto}.fl-role-heading{gap:14px}.fl-role-heading>.fl-btn{width:100%}.fl-role-create .fl-field{flex-basis:100%}.fl-role-detail-title h3{font-size:20px}.fl-role-summary{gap:12px}.fl-role-keys{padding:0 20px}.fl-role-detail .fl-seg{gap:20px}.fl-role-members .fl-table td:last-child{min-width:160px}}
.fl-quota{display:grid;gap:20px}.fl-quota dl{margin:0}.fl-quota dt{color:var(--ink-3);font-size:13px}.fl-quota dd{margin:0;min-width:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.fl-quota-remaining{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}.fl-quota-remaining dd{font-size:30px;font-weight:700;letter-spacing:-.025em;line-height:1.3}.fl-quota-caption{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px;font-size:12px;color:var(--ink-3);font-variant-numeric:tabular-nums}.fl-quota-details{display:grid;gap:12px;padding-top:16px;border-top:1px solid var(--stroke-2)}.fl-quota-details>div{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:baseline;gap:16px}.fl-quota-details dd{text-align:right;font-weight:500}
.fl-version-update{display:flex;flex-direction:column;align-items:flex-end;min-width:0}.fl-version-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:flex-end}.fl-update-message{margin:8px 0 0;max-width:48ch;font-size:12px;line-height:1.6;color:var(--ink-3);overflow-wrap:anywhere}.fl-update-error{color:var(--bad)}
@media(prefers-reduced-motion:reduce){.fl-root *{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;

    // ── 格式化 ────────────────────────────────────────────────
    // 金额一律按网关的币种口径渲染（控制面把网关的展示币种带下来），不能写死 $
    const money = (quota, cur) => {
      if (!cur) return `${Math.round(Number(quota ?? 0))} quota`;
      const amount = (Number(quota ?? 0) / (cur.quotaPerUnit || 500000)) * (cur.rate ?? 1);
      const abs = Math.abs(amount);
      const digits = abs >= 1000 ? 2 : abs >= 1 ? 3 : 4;
      return `${cur.symbol}${amount.toFixed(digits)}`;
    };
    /** 接口里的「美元」金额 → 展示币种（money() 吃的是 quota 单位，别混用） */
    const moneyUsd = (usd, cur) => (cur
      ? `${cur.symbol}${(Number(usd ?? 0) * (cur.rate ?? 1)).toFixed(2)}`
      : `${Number(usd ?? 0).toFixed(2)} USD`);
    const kfmt = (n) => {
      const v = Number(n ?? 0);
      if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M';
      if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'K';
      return String(Math.round(v));
    };
    const fmtUsd = (v) => `$${Number(v).toFixed(Number(v) < 0.01 ? 4 : Number(v) < 1 ? 3 : 2)}`;
    const mmdd = (day) => (day || '').slice(5).replace('-', '/');
    // 只有「额度」这一道闸门：百分比 = 已用 / 已批。没有预警阈值这种策略，只有「用尽」这个事实。
    const quotaRatio = (q) => (q && q.grantedQuota > 0 ? Math.min(1, q.usedQuota / q.grantedQuota) : 0);
    const quotaColor = (q) => (q && q.exhausted ? '#FF453A' : '#0A84FF');
    const quotaPct = (q) => (q && q.grantedQuota > 0 ? `${((q.usedQuota / q.grantedQuota) * 100).toFixed(q.usedQuota / q.grantedQuota < 0.01 ? 2 : 1)}%` : '未发额度');
    const since = (iso) => (iso ? new Date(iso).toLocaleTimeString() : '—');
    const BUCKETS = [
      { key: 'input', label: '输入', color: '#0A84FF' },
      { key: 'output', label: '输出', color: '#BF5AF2' },
      { key: 'cacheRead', label: '缓存命中', color: '#30D158' },
    ];
    const bucketText = (b, label) => (b ? `${label}输入 ${kfmt(b.input)} · 输出 ${kfmt(b.output)} · 缓存命中 ${kfmt(b.cacheRead)}` : null);
    /** 上游余额按**上游自己的币种**显示：网关把它带回来了，但我们不做任何换算 */
    const upstreamMoney = (amount, currency) => {
      const SYM = { CNY: '¥', USD: '$', EUR: '€', JPY: '¥' };
      const sym = currency ? SYM[currency] : null;
      const n = Number(amount).toFixed(Math.abs(Number(amount)) >= 100 ? 2 : 4);
      return sym ? `${sym}${n}` : `${n}${currency ? ' ' + currency : ''}`;
    };
    const TIER_CN = { peak: '峰时', off_peak: '谷时', standard: '标准' };
    const tierName = (t) => TIER_CN[t] || t || '—';
    // 策略的模型口径（控制面存的是 locked/allowlist/free）在界面上说人话
    const MODE_CN = { locked: '锁定', allowlist: '白名单', free: '自由' };
    const modeName = (m) => MODE_CN[m] || m || '—';
    const PALETTE = ['#0A84FF', '#BF5AF2', '#FF9F0A', '#30D158', '#64D2FF', '#FF375F', '#5E5CE6', '#8E8E93'];

    // Follow the host's declared scheme, without reading this panel's own override.
    // DSH can update either ancestor attributes or stylesheets in <head>.
    function useFleetTheme(ref) {
      const read = React.useCallback(() => {
        try {
          const el = ref.current;
          const host = el?.parentElement || document.body;
          const scheme = host && getComputedStyle(host).colorScheme.trim();
          if (scheme === 'dark') return 'dark';
          if (scheme === 'light') return 'cloud';
          const raw = host && getComputedStyle(host).getPropertyValue('--dsw-alias-label-primary').trim();
          if (raw && el) {
            const probe = document.createElement('span');
            probe.style.color = raw;
            el.appendChild(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            const rgb = /^rgba?\(/.test(color) && color.match(/[\d.]+/g);
            if (rgb && rgb.length >= 3) {
              const lum = 0.2126 * +rgb[0] + 0.7152 * +rgb[1] + 0.0722 * +rgb[2];
              return lum < 128 ? 'cloud' : 'dark';
            }
          }
        } catch { /* Fall back to the system only when host theme data is unavailable. */ }
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'cloud';
      }, [ref]);
      const [theme, setTheme] = React.useState('cloud');
      React.useEffect(() => {
        let frame = null;
        const sync = () => setTheme(read());
        const schedule = () => {
          if (frame !== null) return;
          frame = requestAnimationFrame(() => { frame = null; sync(); });
        };
        sync();
        const mo = new MutationObserver(schedule);
        for (let node = ref.current?.parentElement; node; node = node.parentElement) {
          mo.observe(node, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'style'] });
        }
        if (document.head) mo.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'media', 'disabled'] });
        const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
        if (mq) mq.addEventListener('change', schedule);
        return () => {
          mo.disconnect();
          if (mq) mq.removeEventListener('change', schedule);
          if (frame !== null) cancelAnimationFrame(frame);
        };
      }, [read]);
      return theme;
    }

    // ── 基础件 ────────────────────────────────────────────────
    const Row = ({ k, children, v }) => h('div', { className: 'fl-row' },
      h('span', { className: 'fl-k' }, k),
      h('span', { className: 'fl-v' }, v !== undefined ? v : children));

    const Card = ({ title, sub, right, children, className, id }) => h('section', { id, className: `fl-card ${className || ''}` },
      (title || right) ? h('div', { className: 'fl-card-h' },
        h('h2', { className: 'fl-card-t' }, title, sub ? h('span', { className: 'fl-card-s' }, sub) : null),
        right || null) : null,
      children);

    const Stat = ({ k, v, sub, tone, spark, sparkColor, size, mono }) => {
      // 只有一个点画不出趋势线，这时也别给卡片留那段空白
      const withSpark = Boolean(spark && spark.length > 1 && spark.some((x) => Number(x) > 0));
      return h('div', { className: `fl-stat${withSpark ? ' has-spark' : ''}` },
        h('div', { className: 'fl-stat-k' }, k),
        h('div', {
          className: 'fl-stat-v',
          style: {
            ...(tone ? { color: tone } : null),
            ...(mono ? { fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', letterSpacing: 0 } : null),
            ...(size ? { fontSize: size } : null),
          },
        }, v),
        sub ? h('div', { className: 'fl-stat-sub' }, sub) : null,
        withSpark ? h('div', { className: 'fl-spark' }, h(Sparkline, { values: spark, color: sparkColor || '#0A84FF' })) : null);
    };

    const StatRow = ({ children }) => h('div', { className: 'fl-stats' }, children);
    const Empty = ({ children }) => h('div', { className: 'fl-empty' }, children);
    const Search = ({ value, onChange, placeholder, width }) => h('input', {
      className: 'fl-in', value, placeholder: placeholder || '搜索…', 'aria-label': placeholder || '搜索',
      style: { width: width || 210 }, onChange: (e) => onChange(e.target.value),
    });
    const Note = (props) => (props.msg === null || props.msg === undefined ? null
      : h('div', { className: `fl-note ${props.msg.bad ? 'fl-note-bad' : 'fl-note-ok'}` }, props.msg.text));
    const Btn = ({ variant, sm, children, ...rest }) => h('button', {
      type: 'button',
      className: `fl-btn${variant === 'primary' ? ' fl-btn-primary' : variant === 'danger' ? ' fl-btn-danger' : ''}${sm ? ' fl-btn-sm' : ''}`,
      ...rest,
    }, children);

    // ── 图表（全部手写 SVG，无依赖） ──────────────────────────
    let uidSeq = 0;
    const nextUid = () => `fl${++uidSeq}${Math.random().toString(36).slice(2, 7)}`;

    /** Catmull-Rom → 三次贝塞尔；控制点夹在绘图区内，避免平滑把曲线甩出基线 */
    function smoothPath(pts, clampLo, clampHi) {
      if (!pts.length) return '';
      if (pts.length === 1) return `M ${pts[0][0]} ${pts[0][1]}`;
      let d = `M ${pts[0][0]} ${pts[0][1]}`;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i - 1] ?? pts[i];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[i + 2] ?? p2;
        const clamp = (y) => Math.max(clampLo, Math.min(clampHi, y));
        const c1x = p1[0] + (p2[0] - p0[0]) / 6;
        const c1y = clamp(p1[1] + (p2[1] - p0[1]) / 6);
        const c2x = p2[0] - (p3[0] - p1[0]) / 6;
        const c2y = clamp(p2[1] - (p3[1] - p1[1]) / 6);
        d += ` C ${c1x.toFixed(2)} ${c1y.toFixed(2)} ${c2x.toFixed(2)} ${c2y.toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
      }
      return d;
    }

    /** 迷你趋势线：只做形状，不带坐标轴（放在统计卡右下角） */
    function Sparkline({ values, color = '#0A84FF', height = 36 }) {
      const uid = React.useMemo(nextUid, []);
      const vals = (values || []).map((v) => Number(v) || 0);
      const n = vals.length;
      const W = 200, PB = 4, PT = 8;
      const max = Math.max(...vals, 1);
      const innerH = height - PT - PB;
      const xOf = (i) => (n <= 1 ? W / 2 : (W * i) / (n - 1));
      const yOf = (v) => PT + innerH * (1 - v / max);
      const pts = vals.map((v, i) => [xOf(i), yOf(v)]);
      const line = smoothPath(pts, PT, PT + innerH);
      const area = `${line} L ${W} ${height} L 0 ${height} Z`;
      return h('svg', { viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', width: '100%', height, 'aria-hidden': 'true' },
        h('defs', null, h('linearGradient', { id: `${uid}g`, x1: 0, y1: 0, x2: 0, y2: 1 },
          h('stop', { offset: '0%', stopColor: color, stopOpacity: .38 }),
          h('stop', { offset: '100%', stopColor: color, stopOpacity: 0 }))),
        n > 1 ? h('path', { d: area, fill: `url(#${uid}g)` }) : null,
        n > 1 ? h('path', { d: line, fill: 'none', stroke: color, strokeWidth: 1.6, strokeLinecap: 'round', vectorEffect: 'non-scaling-stroke' }) : null);
    }

    /** 量容器宽度：图表按**实测像素**画，字号/线宽就不会被缩放拉扁 */
    function useWidth(ref, fallback = 900) {
      const [w, setW] = React.useState(fallback);
      React.useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const apply = (next) => { const v = Math.max(240, Math.round(next)); setW((prev) => (Math.abs(prev - v) > 1 ? v : prev)); };
        apply(el.getBoundingClientRect().width);
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver((entries) => { for (const e of entries) apply(e.contentRect.width); });
        ro.observe(el);
        return () => ro.disconnect();
      }, [ref]);
      return w;
    }

    /**
     * 面积趋势图：带网格、轴标签、指针十字线与浮动数值气泡。
     * rows: [{ label, value }]（缺数据的天上游已补 0，所以这里不会断）
     */
    function AreaChart({ rows, height = 200, format = (v) => String(v), color = '#0A84FF', tickCount = 6 }) {
      const uid = React.useMemo(nextUid, []);
      const boxRef = React.useRef(null);
      const W = useWidth(boxRef);
      const [hover, setHover] = React.useState(null);
      const data = rows || [];
      const n = data.length;
      const PL = 10, PR = 66, PT = 18, PB = 30;
      const innerW = W - PL - PR;
      const innerH = height - PT - PB;
      const max = Math.max(...data.map((d) => Number(d.value) || 0), 0);
      const scaleMax = max > 0 ? max * 1.12 : 1;
      const step = n > 1 ? innerW / (n - 1) : 0;
      const xOf = (i) => PL + (n <= 1 ? innerW / 2 : step * i);
      const yOf = (v) => PT + innerH * (1 - (Number(v) || 0) / scaleMax);
      const pts = data.map((d, i) => [xOf(i), yOf(d.value)]);
      const line = smoothPath(pts, PT, PT + innerH);
      const area = n > 1 ? `${line} L ${xOf(n - 1).toFixed(2)} ${PT + innerH} L ${PL} ${PT + innerH} Z` : '';
      const ticks = [0, 0.5, 1].map((f) => ({ y: PT + innerH * (1 - f), v: scaleMax * f }));
      const labelEvery = Math.max(1, Math.ceil(n / tickCount));
      // 末尾那天一定要有标签；和前一个标签挨太近就把前一个换掉，否则两个日期叠在一起
      const labelIdx = [];
      for (let i = 0; i < n; i += labelEvery) labelIdx.push(i);
      const last = labelIdx[labelIdx.length - 1] ?? -1;
      const minGap = Math.max(1, Math.round(labelEvery / 2));
      if (n - 1 - last >= minGap) labelIdx.push(n - 1);
      else if (n > 1) labelIdx[labelIdx.length - 1] = n - 1;
      const onMove = (e) => {
        const box = e.currentTarget.getBoundingClientRect();
        const rel = ((e.clientX - box.left) / Math.max(1, box.width)) * W;
        const i = Math.round((rel - PL) / (step || 1));
        setHover(Math.max(0, Math.min(n - 1, i)));
      };
      if (!n) return h(Empty, null, '暂无数据');
      const hovered = hover != null ? data[hover] : null;
      return h('div', { className: 'fl-chart', ref: boxRef },
        h('svg', { viewBox: `0 0 ${W} ${height}`, width: W, height, role: 'img' },
          h('defs', null, h('linearGradient', { id: `${uid}f`, x1: 0, y1: 0, x2: 0, y2: 1 },
            h('stop', { offset: '0%', stopColor: color, stopOpacity: .34 }),
            h('stop', { offset: '100%', stopColor: color, stopOpacity: .01 }))),
          ticks.map((t, i) => h('g', { key: i },
            h('line', { className: 'fl-grid', x1: PL, x2: PL + innerW, y1: t.y, y2: t.y, vectorEffect: 'non-scaling-stroke' }),
            h('text', { className: 'fl-axis', x: W - 2, y: t.y + 3, textAnchor: 'end' }, format(t.v)))),
          area ? h('path', { d: area, fill: `url(#${uid}f)` }) : null,
          line ? h('path', { d: line, fill: 'none', stroke: color, strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke' }) : null,
          data.map((d, i) => (labelIdx.includes(i)
            ? h('text', { key: `x${i}`, className: 'fl-axis', x: xOf(i), y: height - 9, textAnchor: i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' }, d.label)
            : null)),
          hovered ? h('g', null,
            h('line', { x1: xOf(hover), x2: xOf(hover), y1: PT - 4, y2: PT + innerH, stroke: color, strokeWidth: 1, strokeDasharray: '3 3', vectorEffect: 'non-scaling-stroke', opacity: .55 }),
            h('circle', { cx: xOf(hover), cy: yOf(hovered.value), r: 4, fill: color, stroke: 'var(--dsw-alias-bg-layer-1,#fff)', strokeWidth: 2, vectorEffect: 'non-scaling-stroke' })) : null,
          h('rect', {
            x: 0, y: 0, width: W, height, fill: 'transparent', style: { cursor: 'crosshair' },
            onPointerMove: onMove, onPointerLeave: () => setHover(null),
          })),
        hovered ? h('div', {
          className: 'fl-tip',
          style: {
            left: `${(xOf(hover) / W) * 100}%`,
            top: `${Math.max(16, (yOf(hovered.value) / height) * 100 - 3)}%`,
          },
        },
          h('div', { className: 'fl-tip-t' }, hovered.fullLabel || hovered.label),
          h('div', { className: 'fl-tip-v' }, format(hovered.value)),
          hovered.sub ? h('div', { className: 'fl-tip-t', style: { marginTop: 2 } }, hovered.sub) : null) : null);
    }

    /** 环形分布图：中间的合计 + 右侧图例（用 stroke-dasharray 画弧，缺口 3 个单位） */
    function Donut({ slices = [], size = 152, thickness = 15, format = (v) => String(v), unit = '' }) {
      const total = slices.reduce((s, x) => s + (Number(x.value) || 0), 0);
      const R = (size - thickness) / 2 - 3;
      const C = 2 * Math.PI * R;
      let acc = 0;
      const cx = size / 2;
      return h('div', { className: 'fl-donut-wrap' },
        h('div', { className: 'fl-ring', style: { width: size, height: size } },
          h('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}`, role: 'img' },
            h('circle', { cx, cy: cx, r: R, fill: 'none', stroke: 'var(--track)', strokeWidth: thickness }),
            total > 0 ? slices.map((s, i) => {
              const frac = (Number(s.value) || 0) / total;
              const len = Math.max(0, frac * C - 3);
              const off = -acc * C;
              acc += frac;
              return h('circle', {
                key: s.label || i, cx, cy: cx, r: R, fill: 'none',
                stroke: s.color || PALETTE[i % PALETTE.length], strokeWidth: thickness, strokeLinecap: 'round',
                strokeDasharray: `${len.toFixed(2)} ${(C - len).toFixed(2)}`, strokeDashoffset: off.toFixed(2),
                transform: `rotate(-90 ${cx} ${cx})`,
              });
            }) : null),
          h('div', { className: 'fl-ring-c' },
            h('div', { className: 'fl-ring-v' }, total > 0 ? format(total) : '—'),
            h('div', { className: 'fl-ring-k' }, unit))),
        h('div', { style: { flex: '1 1 190px', minWidth: 0 } },
          total > 0
            ? h('div', { className: 'fl-ranks' }, slices.map((s, i) => h('div', { key: s.label || i, className: 'fl-rank', style: { gridTemplateColumns: '1fr auto auto', gap: 10 } },
                h('span', { className: 'fl-rank-l' },
                  h('span', { className: 'fl-dot', style: { background: s.color || PALETTE[i % PALETTE.length], marginRight: 8 } }),
                  s.label),
                h('span', { className: 'fl-dim', style: { fontVariantNumeric: 'tabular-nums' } }, `${(((Number(s.value) || 0) / total) * 100).toFixed(1)}%`),
                h('span', { className: 'fl-rank-v' }, format(s.value)))))
            : h('div', { className: 'fl-dim', style: { fontSize: 12 } }, '窗口内还没有用量')));
    }

    /** 横向排行条：可选刻度线（cap 传「已批额度」，画成条上的参考位） */
    function RankBars({ rows = [], format = (v) => String(v), barColor = '#0A84FF', capFormat }) {
      const max = Math.max(...rows.map((r) => Number(r.value) || 0), 0);
      if (!rows.length || max <= 0) return h(Empty, null, '窗口内还没有用量');
      return h('div', { className: 'fl-ranks' }, rows.map((r, i) => {
        const w = ((Number(r.value) || 0) / max) * 100;
        const capW = r.cap ? Math.min(100, (Number(r.cap) / max) * 100) : null;
        return h('div', { key: r.label || i, className: 'fl-rank' },
          h('span', { className: 'fl-rank-l', title: r.title || r.label }, r.label),
          h('div', { className: 'fl-rank-bar' },
            h('i', { style: { width: `${w}%`, background: r.color || barColor } }),
            capW != null && capW <= 100 ? h('span', { className: 'fl-rank-cap', style: { left: `${capW}%` }, title: capFormat ? capFormat(r.cap) : '' }) : null),
          h('span', { className: 'fl-rank-v' }, format(r.value)));
      }));
    }

    /** token 分桶条（输入/输出/缓存命中占比，真实分桶数据） */
    function BucketBar({ buckets, format = kfmt }) {
      if (!buckets) return null;
      const total = BUCKETS.reduce((s, b) => s + (Number(buckets[b.key]) || 0), 0);
      if (!(total > 0)) return h('div', { className: 'fl-dim', style: { fontSize: 12 } }, '窗口内还没有 token 计费');
      return h('div', null,
        h('div', { className: 'fl-stack' }, BUCKETS.map((b) => {
          const v = Number(buckets[b.key]) || 0;
          if (!v) return null;
          return h('i', { key: b.key, style: { width: `${(v / total) * 100}%`, background: b.color }, title: `${b.label} ${format(v)}` });
        })),
        h('div', { className: 'fl-legend' }, BUCKETS.map((b) => h('span', { key: b.key },
          h('span', { className: 'fl-dot', style: { background: b.color } }),
          `${b.label} ${format(buckets[b.key])} · ${(((Number(buckets[b.key]) || 0) / total) * 100).toFixed(0)}%`))));
    }

    /**
     * 24 小时价格曲线：柱子按档位（峰/谷）上色。
     * 数据来自控制面「拿计价引擎逐小时探测」的结果，不是我们另写的分时规则。
     */
    function PriceCurve({ points = [], format = fmtUsd, currentHour }) {
      const boxRef = React.useRef(null);
      const W = useWidth(boxRef, 480);
      const pts = (points || []).filter((p) => p && p.usd != null);
      if (!pts.length) return null;
      const H = 176, PL = 8, PR = 8, PT = 22, PB = 28;
      const innerW = W - PL - PR, innerH = H - PT - PB;
      const max = Math.max(...pts.map((p) => Number(p.usd) || 0), 1e-9);
      const bw = innerW / 24;
      const tiers = [...new Set(pts.map((p) => p.tier || 'standard'))];
      const colorOf = (t) => (t === 'peak' ? '#FF9F0A' : t === 'off_peak' ? '#0A84FF' : '#8E8E93');
      return h('div', null,
        h('div', { className: 'fl-chart', ref: boxRef },
          h('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img' },
            h('line', { className: 'fl-grid', x1: PL, x2: PL + innerW, y1: PT + innerH, y2: PT + innerH, vectorEffect: 'non-scaling-stroke' }),
            pts.map((p) => {
              const v = Number(p.usd) || 0;
              const hgt = Math.max(2, (v / max) * innerH);
              const x = PL + p.hour * bw + 1;
              return h('rect', {
                key: p.hour, x, y: PT + innerH - hgt, width: Math.max(2, bw - 2), height: hgt, rx: 3,
                fill: colorOf(p.tier || 'standard'), opacity: p.hour === currentHour ? 1 : .78,
              });
            }),
            currentHour != null ? h('line', {
              x1: PL + currentHour * bw + bw / 2, x2: PL + currentHour * bw + bw / 2, y1: PT - 8, y2: PT + innerH,
              stroke: 'var(--ink-2)', strokeWidth: 1, strokeDasharray: '3 3', vectorEffect: 'non-scaling-stroke',
            }) : null,
            pts.filter((p) => p.hour % 3 === 0).map((p) => h('text', {
              key: `t${p.hour}`, className: 'fl-axis', x: PL + p.hour * bw + bw / 2, y: H - 6, textAnchor: 'middle',
            }, String(p.hour).padStart(2, '0'))))),
        h('div', { className: 'fl-legend' },          tiers.map((t) => {
            const same = pts.filter((p) => (p.tier || 'standard') === t);
            const v = same.length ? Math.max(...same.map((p) => Number(p.usd) || 0)) : 0;
            return h('span', { key: t },
              h('span', { className: 'fl-dot', style: { background: colorOf(t) } }),
              `${tierName(t)} ${format(v)}`);
          }),
          h('span', { className: 'fl-dim' }, '横轴为 UTC 小时（计价规则的 hour("UTC") 与之一致）'),
          currentHour != null ? h('span', { className: 'fl-dim' }, `虚线 = 当前 ${String(currentHour).padStart(2, '0')}:00 UTC`) : null));
    }

    // ── 团队管理：数据与写操作 ──────────────────────────────────
    // 浏览器侧**不持有任何管理令牌**：读走 /api/dsh-fleet/admin/team，写走 /api/dsh-fleet/admin/action，
    // 令牌只在 DSH 宿主进程里，由插件转发给控制面。
    const adminAction = async (body) => {
      const res = await fetch('/api/dsh-fleet/admin/action', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return res.json();
    };

    function useMemberTeam() {
      const ref = React.useRef(null);
      if (!ref.current) {
        const read = async (url) => {
          const response = await fetch(url, { credentials: 'same-origin' });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
          return data;
        };
        ref.current = createMemberTeamState({
          readStatus: () => read('/api/dsh-fleet/status'),
          readTeam: () => read('/api/dsh-fleet/admin/team'),
          action: adminAction,
        });
      }
      const state = ref.current;
      const [view, setView] = React.useState(() => state.getSnapshot());
      React.useEffect(() => {
        const unsubscribe = state.subscribe(setView);
        setView(state.getSnapshot());
        const refresh = async () => { if (await state.refreshSelf()) await state.refreshTeam(); };
        void refresh();
        const timer = window.setInterval(() => void refresh(), 30_000);
        return () => { window.clearInterval(timer); unsubscribe(); state.dispose(); };
      }, [state]);
      return [view, state];
    }

    function useWriter(state) {
      const { busy, msg } = state.getSnapshot();
      return { busy, msg, setMsg: state.setMessage, run: state.execute };
    }

    /**
     * 换权限组的两条守卫（服务端按同样的口径也拦一次）：不能改自己、不能把最后一个管理员降级。
     * 返回锁住的原因，没锁返回 null —— 两处成员表共用一份文案，免得各写各的、慢慢漂移。
     */
    const roleGuardReason = (isSelf, isAdmin, adminCount) => (isSelf
      ? '不能改自己的权限组（找另一个管理员帮你改）'
      : (isAdmin && adminCount <= 1 ? '最后一个管理员，不能降级' : null));

    /**
     * 对一把密钥动手（停用 / 删）的两条守卫 —— 与 Control Plane 的 Join Key 生命周期 module 同一口径。
     * 「成员与配额」和「权限组」两页共用这份文案。
     */
    const keyGuardReason = (isSelf, isAdmin, adminCount) => (isSelf
      ? '不能动自己的密钥（会立刻把自己断开）'
      : (isAdmin && adminCount <= 1 ? '最后一个管理员，别动他的密钥' : null));

    /** 只数 active 且拥有有效 Join Key 的管理员；成员清单提供状态，不需要读取密钥明文。 */
    const adminCountOf = (rows, roles) => rows.filter((e) => roles.find((r) => r.id === e.role_id)?.is_admin && e.status === 'active' && e.has_active_join_key).length;

    /**
     * 换权限组的那条 `<select>` ——「成员与配额」和「权限组」两页共用一份，别再各抄一遍。
     * 两条守卫（服务端按同样口径也拦一次）来自 roleGuardReason：不能改自己、不能把最后一个管理员降级；
     * 锁住时在下拉下面当场写清原因，认不出「你自己」时也先锁住 —— 否则点下去只会撞服务端 400。
     */
    function MemberRoleSelect({ employee, roles, adminCount, mayWrite, selfUsername, busy, run }) {
      const isAdmin = Boolean(roles.find((r) => r.id === employee.role_id)?.is_admin);
      const blocked = roleGuardReason(selfUsername === employee.username, isAdmin, adminCount);
      return h('span', null,
        h('select', {
          className: 'fl-sel', value: employee.role_id ?? '',
          disabled: busy || !mayWrite || !selfUsername || Boolean(blocked),
          title: blocked ?? (mayWrite ? '' : '需要「管密钥与权限」权限'),
          onChange: (ev) => void run({ action: 'set-role', employeeId: employee.id, roleId: Number(ev.target.value) },
            `${employee.username} 的权限组已改，插件下一轮同步就换界面`),
        }, roles.map((r) => h('option', { key: r.id, value: r.id }, r.name))),
        blocked ? h('div', { className: 'fl-dim', style: { fontSize: 10.5, marginTop: 4, maxWidth: 190, whiteSpace: 'normal' } }, blocked) : null);
    }

    // ── 入网卡片：用 NovaFlow 账号接入；账号决定成员身份和团队 ──
    function JoinCard({ revoked, current, onJoined, defaultControlPlane }) {
      const [account, setAccount] = React.useState('');
      const [password, setPassword] = React.useState('');
      const [controlPlane, setControlPlane] = React.useState(defaultControlPlane || '');
      const [busy, setBusy] = React.useState(false);
      const [msg, setMsg] = React.useState(null);
      const join = async () => {
        setBusy(true); setMsg(null);
        try {
          const res = await fetch('/api/dsh-fleet/join', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              username: account.trim(), password,
              controlPlane: controlPlane.trim(), force: Boolean(revoked),
            }),
          });
          const r = await res.json();
          if (!r.ok) { setMsg({ bad: true, text: r.error }); return; }
          setMsg({
            text: `已接入：${r.username ?? '—'}（策略 ${r.policy ?? '—'}）`
              + `　模型：${(r.models || []).join('、') || '—'}` + (r.note ? `　${r.note}` : ''),
          });
          setPassword('');
          await onJoined?.();
        } catch (e) {
          setMsg({ bad: true, text: String(e && e.message ? e.message : e) });
        } finally { setBusy(false); }
      };
      return h(Card, {
        title: revoked ? '凭据已被吊销' : '接入团队网关',
        sub: revoked ? '用 NovaFlow 账号重新接入即可' : '用你的 NovaFlow 账号登录；账号必须已加入团队',
      },
        revoked && current ? h('div', { className: 'fl-note fl-note-bad' },
          `本机原来绑定的成员是 ${current}，现在需要重新接入。`) : null,
        h('div', { className: 'fl-field', style: { marginTop: 4 } },
          h('label', null, 'NovaFlow 账号'),
          h('input', {
            className: 'fl-in', placeholder: '用户名或邮箱', value: account, spellCheck: false,
            autoComplete: 'username', 'aria-label': 'NovaFlow 账号',
            onChange: (e) => { setAccount(e.target.value); setMsg(null); },
          })),
        h('div', { className: 'fl-field' },
          h('label', null, '密码'),
          h('input', {
            className: 'fl-in', type: 'password', placeholder: 'NovaFlow 账号密码', value: password,
            autoComplete: 'current-password', 'aria-label': 'NovaFlow 密码',
            onChange: (e) => { setPassword(e.target.value); setMsg(null); },
          })),
        h('div', { className: 'fl-field' },
          h('label', null, '控制面地址'),
          h('input', {
            className: 'fl-in fl-mono', placeholder: 'https://cp.example.com', value: controlPlane,
            spellCheck: false, 'aria-label': '控制面地址',
            onChange: (e) => { setControlPlane(e.target.value); setMsg(null); },
          })),
        h('div', { className: 'fl-actions' },
          h(Btn, { variant: 'primary', disabled: busy || !account.trim() || !password || !controlPlane.trim(), onClick: () => void join() },
            busy ? [h('span', { className: 'fl-spin', key: 's' }), '接入中…'] : '接入'),
          h('span', { className: 'fl-dim', style: { fontSize: 11.5 } },
            revoked ? '接入会换掉本机凭据' : '账号密码只用于本次登录，不会保存在本机')),
        h(Note, { msg }),
        h('div', { className: 'fl-dim', style: { marginTop: 10, fontSize: 11.5 } },
          '也可以在终端里跑：fleet-agent enroll --account <账号> --password <密码> --cp <控制面地址>'));
    }

    // ── 分支：团队网关（每个身份都有，按权限只读/可写） ──
    function FleetCard({ state = {}, reload }) {
      const [probe, setProbe] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      // 手动刷新的反馈：进行中显示旋转 + 文案变化，完成后给一条「已刷新 hh:mm:ss」的确认
      const [refreshing, setRefreshing] = React.useState(false);
      const [refreshedAt, setRefreshedAt] = React.useState(null);
      const [confirmUnbind, setConfirmUnbind] = React.useState(false);
      const load = reload ?? (async () => false);

      const manualRefresh = React.useCallback(async () => {
        setRefreshing(true);
        setRefreshedAt(null);
        try {
          const ok = await load();
          setRefreshedAt(ok ? new Date().toLocaleTimeString() : '失败');
        } finally { setRefreshing(false); }
      }, [load]);

      /** 取消绑定 = 删掉本机凭据、撤掉写进 profile 的 provider，回到「刚装插件」那一页 */
      const unbind = async () => {
        setBusy(true);
        try {
          const res = await fetch('/api/dsh-fleet/unbind', { method: 'POST', credentials: 'same-origin' });
          const r = await res.json();
          if (!r.ok) { setProbe({ ok: false, error: r.error }); return; }
          setConfirmUnbind(false);
          await load();
        } finally { setBusy(false); }
      };

      const doProbe = async () => {
        setBusy(true);
        try {
          const res = await fetch('/api/dsh-fleet/probe', { credentials: 'same-origin' });
          setProbe(await res.json());
        } catch (e) {
          setProbe({ ok: false, error: String(e) });
        } finally { setBusy(false); }
      };

      if (state.loading) return h(Card, null, h('div', { className: 'fl-dim' }, '读取中…'));
      if (state.enrolled === false || state.revoked) {
        return h(JoinCard, {
          revoked: Boolean(state.revoked),
          current: state.revoked ? (state.auth?.employee ?? null) : null,
          defaultControlPlane: state.defaultControlPlane,
          onJoined: load,
        });
      }
      const models = (state.provider && state.provider.models) || [];
      const noModels = models.length === 0;
      const quota = state.quota || null;
      const usage = state.usage || null;
      const cur = state.currency;
      const gatewaySvg = h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': 'true' },
        h('circle', { cx: 12, cy: 12, r: 8.5 }), h('path', { d: 'M3.5 12h17' }), h('path', { d: 'M12 3.5c2.4 2.6 2.4 14.4 0 17' }));
      return h('div', null,
        h(StatRow, null,
          h(Stat, {
            k: '接入状态', v: state.lastError ? '同步异常' : '已接入',
            tone: state.lastError ? '#FF453A' : '#30D158',
            sub: state.lastError ? state.lastError : `最近同步 ${since(state.lastSyncAt)}`,
          }),
          h(Stat, {
            k: '可用模型', v: String(models.length),
            tone: noModels ? '#FF9F0A' : null,
            sub: state.provider?.phase === 'pending' ? '等待模型目录后应用' : noModels ? '网关当前无可用模型' : models.join('、'),
          }),
          h(Stat, { k: '已应用版本', v: state.appliedVersion || '待应用', mono: true, size: 15,
            sub: state.configVersion && state.configVersion !== state.appliedVersion ? `待应用配置 ${state.configVersion}`
              : `${state.provider ? state.provider.route : '—'} 应用于 ${since(state.provider && state.provider.appliedAt)}` })),
        h('div', { className: 'fl-grid-2' },
          h(Card, { title: '额度', sub: '硬闸门：归零即 403',
            right: quota?.exhausted ? h('span', { className: 'fl-pill fl-bad' }, '额度已用尽') : null },
            quota
              ? h('div', { className: 'fl-quota' },
                  h('dl', { className: 'fl-quota-remaining' },
                    h('dt', null, '剩余额度'),
                    h('dd', { style: { color: quota.exhausted ? 'var(--bad)' : undefined } }, money(quota.remainingQuota, cur))),
                  h('div', { className: 'fl-quota-progress' },
                    h('div', { className: 'fl-quota-caption' },
                      h('span', null, '额度使用率'), h('span', null, quotaPct(quota))),
                    h('div', { className: 'fl-stack', role: 'meter', 'aria-label': '额度使用率',
                      'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': quotaRatio(quota) * 100,
                      'aria-valuetext': quotaPct(quota) },
                      h('i', { style: { width: `${quotaRatio(quota) * 100}%`, background: quota.exhausted ? 'var(--bad)' : 'var(--accent)' } }))),
                  h('dl', { className: 'fl-quota-details' },
                    [['已用', quota.usedQuota], ['已批', quota.grantedQuota]].map(([label, value]) =>
                      h('div', { key: label }, h('dt', null, label), h('dd', null, money(value, cur))))))
              : h('div', { className: 'fl-dim', style: { fontSize: 12 } }, '控制面还没下发额度')),
          h(Card, { title: 'token 分桶', sub: usage ? '本月' : null },
            usage ? h(BucketBar, { buckets: usage.month && usage.month.buckets }) : h('div', { className: 'fl-dim', style: { fontSize: 12 } }, '—'))),
        h(Card, { title: '接入明细', sub: '网关地址与目录同步状态' },
          h('div', { className: 'fl-rows' },
            h(Row, { k: '网关地址' }, h('span', { className: 'fl-mono' }, state.gatewayBaseUrl || '—')),
            h(Row, { k: '模型来源' }, noModels ? h('span', { className: 'fl-pill fl-warn' }, '空') : models.join('、')),
            state.modelsStale
              ? h(Row, { k: '目录' }, h('span', { className: 'fl-pill fl-warn' }, `${state.gatewayCatalog === null ? '取不到（等待重试）' : '取不到（沿用上次）'}${state.catalogError ? ' · ' + state.catalogError : ''}`))
              : null,
            h(Row, { k: '控制面' }, h('span', { className: 'fl-mono' }, state.controlPlane || '—')),
            h(Row, { k: '设备 ID' }, h('span', { className: 'fl-mono' }, state.deviceId != null ? `#${state.deviceId}` : '—')),
            h(Row, { k: '入网时间' }, since(state.since)),
            state.lastError ? h(Row, { k: '错误' }, h('span', { className: 'fl-pill fl-bad' }, state.lastError)) : null),
          h('div', { className: 'fl-actions' },
            h(Btn, { onClick: doProbe, disabled: busy || refreshing },
              busy ? [h('span', { className: 'fl-spin', key: 's' }), '探测中…'] : [gatewaySvg, ' 探测网关连通']),
            h(Btn, { onClick: () => void manualRefresh(), disabled: refreshing || busy },
              refreshing ? [h('span', { className: 'fl-spin', key: 's' }), '刷新中…'] : '刷新'),
            h('span', { style: { flex: 1 } }),
            confirmUnbind
              ? [
                  h('span', { key: 'q', className: 'fl-dim', style: { fontSize: 11.5 } },
                    '取消后本机凭据会删除、provider 撤掉，需要重新贴一串网关密钥'),
                  h(Btn, { key: 'y', variant: 'danger', disabled: busy, onClick: () => void unbind() }, '确认取消绑定'),
                  h(Btn, { key: 'n', disabled: busy, onClick: () => setConfirmUnbind(false) }, '算了'),
                ]
              : [
                  h(Btn, {
                    key: 'c', disabled: busy,
                    title: '断开当前网关，回到入网页',
                    onClick: () => { setConfirmUnbind(true); setRefreshedAt(null); },
                  }, '更换网关'),
                  h(Btn, { key: 'u', disabled: busy, onClick: () => { setConfirmUnbind(true); } }, '取消绑定'),
                ],
            refreshedAt !== null
              ? h('span', { className: refreshedAt === '失败' ? 'fl-dim' : 'fl-done', style: { fontSize: 12 } },
                  refreshedAt === '失败' ? '刷新失败' : `已刷新 ${refreshedAt}`)
              : null),
          probe
            ? h('div', { style: { marginTop: 12 } },
                h('span', { className: probe.ok ? 'fl-pill fl-ok' : 'fl-pill fl-bad' },
                  probe.ok ? `连通 · ${probe.ms}ms · ${(probe.models || []).length} 个模型` : '不通'),
                probe.error ? h('span', { className: 'fl-dim', style: { marginLeft: 8 } }, probe.error) : null)
            : null));
    }

    // Gateway 计量诊断：保留现有趋势、上游余额与对账能力。
    const METRICS = [
      { id: 'quota', label: '用量' },
      { id: 'tokens', label: 'Token' },
      { id: 'requests', label: '请求' },
    ];

    function GatewayMeteringBranch() {
      const [state, setState] = React.useState({ loading: true });
      const [metric, setMetric] = React.useState('quota');
      React.useEffect(() => {
        const load = async () => {
          try {
            const res = await fetch('/api/dsh-fleet/admin/summary', { credentials: 'same-origin' });
            setState({ loading: false, ...(await res.json()) });
          } catch (e) { setState({ loading: false, ok: false, error: String(e) }); }
        };
        void load();
        const timer = window.setInterval(() => void load(), 30_000);
        return () => window.clearInterval(timer);
      }, []);
      if (state.loading) return h(Card, null, h('div', { className: 'fl-dim' }, '读取中…'));
      if (state.ok === false) {
        return h(Card, { title: '概览', right: h('span', { className: 'fl-pill fl-warn' }, '未启用') },
          h('div', { className: 'fl-dim', style: { fontSize: 12 } }, state.error || '本实例没配控制面管理员令牌，管理端看板不可用。'));
      }
      const rows = state.employees || [];
      const cur = state.currency;
      const t = state.totals;
      const daily = state.daily || [];
      const byModel = state.byModel || [];
      const moneyFmt = (v) => money(v, cur);
      const metricValue = (d) => (metric === 'quota' ? d.quota : metric === 'tokens' ? (d.input || 0) + (d.output || 0) + (d.cacheRead || 0) : d.requests);
      const metricFormat = (v) => (metric === 'quota' ? moneyFmt(v) : kfmt(v));
      const trendRows = daily.map((d) => ({
        label: mmdd(d.day), fullLabel: d.day, value: metricValue(d),
        sub: `${kfmt((d.input || 0) + (d.output || 0))} token · ${d.requests || 0} 次请求`,
      }));
      const quotaSeries = daily.map((d) => d.quota);
      const requestSeries = daily.map((d) => d.requests);
      const modelSorted = [...byModel].sort((a, b) => (b.quota || 0) - (a.quota || 0));
      const topModels = modelSorted.slice(0, 6);
      const restModels = modelSorted.slice(6);
      const slices = [
        ...topModels.map((m, i) => ({ label: m.model, value: m.quota || 0, color: PALETTE[i % PALETTE.length] })),
        restModels.length ? { label: `其它 ${restModels.length} 个`, value: restModels.reduce((s, m) => s + (m.quota || 0), 0), color: '#8E8E93' } : null,
      ].filter(Boolean);
      const ranking = [...rows].sort((a, b) => ((b.usage && b.usage.month && b.usage.month.usedQuota) || 0) - ((a.usage && a.usage.month && a.usage.month.usedQuota) || 0)).slice(0, 6)
        .map((e) => ({
          label: e.username, value: (e.usage && e.usage.month && e.usage.month.usedQuota) || 0,
          cap: e.quota && e.quota.grantedQuota ? e.quota.grantedQuota : null,
          color: PALETTE[(rows.indexOf(e)) % PALETTE.length],
          title: `${e.username}${e.policy ? ' · ' + e.policy : ''}`,
        }));
      return h('div', null,
        h(StatRow, null,
          h(Stat, { k: '员工', v: String(rows.length), sub: t && t.month ? `本月合计 ${money(t.month.usedQuota, cur)}` : null }),
          h(Stat, {
            k: '本月用量', v: t && t.usage && t.usage.month ? money(t.usage.month.usedQuota, cur) : '—',
            sub: t && t.quota ? `已批 ${money(t.quota.grantedQuota, cur)} · 剩余 ${money(t.quota.remainingQuota, cur)}` : null,
            spark: quotaSeries, sparkColor: '#0A84FF',
          }),
          h(Stat, {
            k: '本月 token', v: t && t.usage && t.usage.buckets ? kfmt((t.usage.buckets.input || 0) + (t.usage.buckets.output || 0)) : '—',
            sub: t && t.usage && t.usage.buckets ? `输入 ${kfmt(t.usage.buckets.input)} · 输出 ${kfmt(t.usage.buckets.output)}` : null,
          }),
          h(Stat, {
            k: '本月请求', v: String(rows.reduce((s2, e) => s2 + ((e.quota && e.quota.requests) || 0), 0)),
            sub: quotaSeries.length ? `近 ${quotaSeries.length} 天趋势见下图` : null,
            spark: requestSeries, sparkColor: '#BF5AF2',
          })),
        h(Card, {
          title: '用量趋势',
          sub: daily.length ? `近 ${daily.length} 天` : null,
          right: h('div', { className: 'fl-seg', style: { margin: 0 } }, METRICS.map((m) => h('button', {
            key: m.id, type: 'button', className: 'fl-seg-btn', 'aria-selected': metric === m.id,
            onClick: () => setMetric(m.id),
          }, m.label))),
        },
          h(AreaChart, { rows: trendRows, format: metricFormat, color: metric === 'requests' ? '#BF5AF2' : '#0A84FF' })),
        h('div', { className: 'fl-grid-2' },
          h(Card, { title: '模型用量分布', sub: state.byModelWindowDays ? `近 ${state.byModelWindowDays} 天` : null },
            h(Donut, { slices, format: moneyFmt, unit: '合计' })),
          h(Card, { title: '用量排行', sub: '本月 · 竖线是已批额度' },
            h(RankBars, { rows: ranking, format: moneyFmt, capFormat: moneyFmt }))),
        h(Card, { title: '上游与对账' },
          h('div', { className: 'fl-rows' },
            h(Row, { k: '额度' }, t && t.quota ? `已批 ${money(t.quota.grantedQuota, cur)} · 已用 ${money(t.quota.usedQuota, cur)} · 剩余 ${money(t.quota.remainingQuota, cur)}` : '—'),
            h(Row, { k: 'token 分桶' }, t && t.usage ? h('span', null, bucketText(t.usage.buckets, '本月 ')) : '—'),
            (state.upstream || []).map((c) => h(Row, { key: c.name, k: c.name },
              c.balance != null
                // 用**上游自己的币种**显示（网关不替上游换算，只如实转述）
                ? h('span', { className: Number(c.balance) <= 0 ? 'fl-pill fl-bad' : '' }, upstreamMoney(c.balance, c.currency))
                : h('span', { className: 'fl-dim' }, `查不到${c.error ? ' · ' + c.error : ''}`))),
            state.reconciliation ? h(Row, { k: '对账' }, h(Recon, { reconciliation: state.reconciliation })) : null)));
    }

    // 对账只看最近一段窗口：窗口内没有不一致就不再报，历史噪声不长期挂告警
    function Recon(props) {
      const r = props.reconciliation;
      const span = r && r.maxAgeHours ? `近 ${r.maxAgeHours}h` : '近期';
      if (!r || !r.checked) return h('span', { className: 'fl-pill fl-neutral' }, `${span} 无对账记录`);
      return r.mismatched
        ? h('span', { className: 'fl-pill fl-warn' }, `${span} ${r.checked} 条中 ${r.mismatched} 条不一致`)
        : h('span', { className: 'fl-pill fl-ok' }, `${span} ${r.checked} 条一致`);
    }

    /** 单价一行：输入 / 缓存命中 / 输出（每百万 token，USD） */
    const RateLine = ({ r, tag }) => h('div', { style: { fontSize: 12.5, lineHeight: 1.75, fontVariantNumeric: 'tabular-nums' } },
      tag ? h('span', { className: 'fl-pill fl-neutral', style: { marginRight: 8 } }, tag) : null,
      h('b', null, fmtUsd(r.input)), h('span', { className: 'fl-dim' }, ' 输入'),
      h('span', { className: 'fl-dim' }, ' · '),
      h('b', null, fmtUsd(r.cacheRead)), h('span', { className: 'fl-dim' }, ' 命中'),
      h('span', { className: 'fl-dim' }, ' · '),
      h('b', null, fmtUsd(r.output)), h('span', { className: 'fl-dim' }, ' 输出'));

    // ── 分支：价格表 ──
    function PricingBranch({ team, reload, can, perms, state }) {
      const cur = team.currency;
      const { busy, msg, setMsg, run } = useWriter(state);
      const [q, setQ] = React.useState('');
      const [open, setOpen] = React.useState(null);
      const [expr, setExpr] = React.useState('');
      const [usage, setUsage] = React.useState({ p: 1200, c: 300, cr: 0 });
      const [preview, setPreview] = React.useState(null);
      const [curve, setCurve] = React.useState(null);
      const [curveBusy, setCurveBusy] = React.useState(false);
      const mayWrite = can('pricing:write');
      const all = team.models || [];
      const kw = q.trim().toLowerCase();
      const models = kw ? all.filter((m) => m.model_name.toLowerCase().includes(kw)) : all;
      const priced = all.filter((m) => m.priced).length;
      const num = (v) => Number(v) || 0;
      const opts = { p: num(usage.p), c: num(usage.c), cr: num(usage.cr) };

      // 一天 24 小时的价格曲线：控制面拿计价引擎逐小时探测，我们只画
      const loadCurve = async (model, u) => {
        setCurveBusy(true);
        try {
          const r = await adminAction({ action: 'price-curve', model, usage: u });
          setCurve(r.ok ? r.result : { ok: false, error: r.error });
        } catch (e) {
          setCurve({ ok: false, error: String(e && e.message ? e.message : e) });
        } finally { setCurveBusy(false); }
      };

      const trial = async (action) => {
        setMsg(null);
        const r = await run({ action, model: open, expr, usage: opts });
        const pre = r && (r.preview || r);
        if (!r) { setPreview(null); return; }
        if (!pre || pre.ok === false) { setMsg({ bad: true, text: (pre && pre.error) || '表达式无效' }); setPreview(null); return; }
        setPreview(pre);
        if (action === 'set-price') setMsg({ text: `已保存，参考价 ${money(pre.quota, cur)}` });
        void loadCurve(open, opts);
      };

      return h('div', null,
        h(StatRow, null,
          h(Stat, { k: '在架模型', v: String(all.length) }),
          h(Stat, {
            k: '已配价', v: `${priced} / ${all.length}`,
            tone: priced === all.length ? null : '#FF9F0A',
            sub: priced === all.length ? '全部可被调用' : '未配价的模型调用会被网关拒绝',
          }),
          h(Stat, { k: '计价口径', v: 'USD / 100万', sub: `quota_per_unit ${team.quotaPerUnit ?? '—'}` })),
        h(Card, {
          title: '模型单价',
          sub: '单价由网关的计价引擎实时反推，不是另写一套解析',
          right: h(Search, { value: q, onChange: setQ, placeholder: '搜索模型…' }),
        },
          h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null,
              h('th', null, '模型'), h('th', null, '渠道'),
              h('th', null, '单价（USD / 百万 token）'), h('th', null, ''))),
            h('tbody', null, models.length === 0
              ? h('tr', null, h('td', { colSpan: 4 },
                  h(Empty, null, all.length ? '没有匹配的模型' : '网关当前没有在架模型 —— 先去「渠道」加一个上游')))
              : models.map((m) => h('tr', { key: m.model_name },
                  h('td', { className: 'tight' }, h('strong', { style: { fontWeight: 620 } }, m.model_name)),
                  h('td', { className: 'tight' }, h('span', { className: 'fl-dim' }, (m.channels || []).map((c) => c.name).join('、') || '—')),
                  h('td', null, !m.priced
                    ? h('span', { className: 'fl-pill fl-bad' }, '未配价 · 调用会被拒')
                    : ((m.rates && m.rates.length)
                        ? m.rates.map((r, i) => h(RateLine, { key: i, r, tag: m.rates.length > 1 ? tierName(r.tier) : null }))
                        : h('span', { className: 'fl-dim' }, '反推不出单价（表达式可能依赖其它变量）'))),
                  h('td', { style: { textAlign: 'right', paddingRight: 0 } }, h(Btn, {
                    sm: true, disabled: !mayWrite, title: mayWrite ? '' : '需要「改价」权限',
                    onClick: () => {
                      setOpen(m.model_name); setExpr(m.expr || ''); setPreview(null); setMsg(null); setCurve(null);
                      void loadCurve(m.model_name, opts);
                    },
                  }, '编辑')))))),
        open ? h(Card, {
          title: `编辑 ${open} 的价格`,
          sub: '先试算再保存，写错会被 400 拒',
          right: h(Btn, { sm: true, onClick: () => { setOpen(null); setPreview(null); setMsg(null); setCurve(null); } }, '收起'),
        },
          h('div', { className: 'fl-grid-2' },
            h('div', null,
              h('textarea', {
                className: 'fl-ta', value: expr, spellCheck: false,
                onChange: (e) => { setExpr(e.target.value); setPreview(null); },
              }),
              h('div', { className: 'fl-actions' },
                h('span', { className: 'fl-dim', style: { fontSize: 11.5 } }, '试算：'),
                h('span', { className: 'fl-inline' },
                  h('input', { className: 'fl-in', style: { width: 78 }, type: 'number', value: usage.p, onChange: (e) => setUsage({ ...usage, p: e.target.value }) }),
                  '输入'),
                h('span', { className: 'fl-inline' },
                  h('input', { className: 'fl-in', style: { width: 78 }, type: 'number', value: usage.cr, onChange: (e) => setUsage({ ...usage, cr: e.target.value }) }),
                  '缓存命中'),
                h('span', { className: 'fl-inline' },
                  h('input', { className: 'fl-in', style: { width: 78 }, type: 'number', value: usage.c, onChange: (e) => setUsage({ ...usage, c: e.target.value }) }),
                  '输出'),
                h(Btn, { disabled: busy, onClick: () => void trial('preview-price') }, busy ? [h('span', { className: 'fl-spin', key: 's' }), '计算中…'] : '试算'),
                h(Btn, { variant: 'primary', disabled: busy || !preview, onClick: () => void trial('set-price') }, '保存'),
                h(Btn, { disabled: curveBusy, onClick: () => void loadCurve(open, opts) }, curveBusy ? [h('span', { className: 'fl-spin', key: 's' }), '探测中…'] : '更新曲线')),
              preview ? h('div', { className: 'fl-note fl-note-ok' },
                `试算结果：${money(preview.quota, cur)}　quota ${preview.quota} · USD ${preview.usd} · 档位 ${preview.tier || '—'}`) : null,
              h(Note, { msg }),
              h('div', { className: 'fl-dim', style: { marginTop: 10, fontSize: 11.5 } },
                '变量：p 输入(缓存未命中) · cr 缓存命中 · c 输出 · len 上下文长度。分时价写成条件，例如：'
                + ' hour("UTC") < 4 ? tier("谷时", p * 0.15) : tier("峰时", p * 0.3)')),
            h('div', { className: 'fl-sub-card' },
              h('div', { className: 'fl-card-t', style: { marginBottom: 6 } }, '一天的价格曲线'),
              h('div', { className: 'fl-dim', style: { fontSize: 11.5, marginBottom: 8 } },
                '按试算里的这份用量，逐小时问计价引擎要价 —— 分时规则改了这张图自己会变'),
              curveBusy && !curve ? h('div', { className: 'fl-dim', style: { fontSize: 12 } }, '探测中…') : null,
              curve && curve.ok === false ? h('div', { className: 'fl-dim', style: { fontSize: 12 } }, curve.error || '取不到曲线') : null,
              curve && curve.ok ? h(PriceCurve, { points: curve.points, currentHour: curve.currentUtcHour }) : null,
              curve && curve.ok && new Set((curve.points || []).map((p) => p.tier)).size <= 1
                ? h('div', { className: 'fl-dim', style: { fontSize: 11.5, marginTop: 6 } }, '这份表达式全时段同价') : null))) : null));
    }

    /**
     * 自绘下拉（替代原生 select）。
     * options: [{ value, label, tag?, group? }] —— 同 group 的归到一个分组标题下；带 search 时可按名筛选。
     * 面板绝对定位在按钮下方、高度写死（max-height + 内部滚动），所以滚页面时它只跟着表单平移，
     * 绝不会像原生弹出层那样随着「锚点下方剩余空间」越滚越长。
     */
    function Dropdown({ value, options = [], onChange, placeholder = '请选择', searchPlaceholder = '筛选…', width }) {
      const [open, setOpen] = React.useState(false);
      const [q, setQ] = React.useState('');
      const [up, setUp] = React.useState(false);
      const wrapRef = React.useRef(null);
      const current = options.find((o) => o.value === value) || null;
      // 面板固定 320px：下方塞不下就往上开（面板自己滚，不跟着视口算）
      const toggle = () => {
        if (!open) {
          const box = wrapRef.current?.getBoundingClientRect();
          const below = box ? window.innerHeight - box.bottom : 0;
          setUp(below < 340 && (box?.top ?? 0) > below);
          setQ('');
        }
        setOpen((o) => !o);
      };
      React.useEffect(() => {
        if (!open) return;
        const onDown = (e) => { if (!wrapRef.current?.contains(e.target)) setOpen(false); };
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('pointerdown', onDown, true);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('pointerdown', onDown, true);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);
      const kw = q.trim().toLowerCase();
      const matched = kw ? options.filter((o) => `${o.label} ${o.value} ${o.tag || ''}`.toLowerCase().includes(kw)) : options;
      const groups = [];
      for (const o of matched) {
        const name = o.group || '';
        if (!groups.length || groups[groups.length - 1].name !== name) groups.push({ name, items: [] });
        groups[groups.length - 1].items.push(o);
      }
      const pick = (v) => { onChange(v); setOpen(false); };
      return h('div', { className: 'fl-dd', ref: wrapRef, style: width ? { width } : null },
        h('button', {
          type: 'button', className: 'fl-dd-btn', 'aria-expanded': open, 'aria-haspopup': 'listbox',
          onClick: toggle, 'aria-label': placeholder,
        },
          h('span', { className: `fl-dd-val${current ? '' : ' fl-dd-val-empty'}` }, current ? current.label : placeholder),
          h('svg', {
            className: 'fl-dd-caret', width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
            stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', 'aria-hidden': 'true',
          }, h('path', { d: 'M6 9l6 6 6-6' }))),
        open ? h('div', { className: `fl-dd-panel${up ? ' fl-dd-panel-up' : ''}`, role: 'listbox' },
          h('div', { className: 'fl-dd-search' },
            h(Search, { value: q, onChange: setQ, placeholder: searchPlaceholder, width: '100%' })),
          matched.length === 0 ? h('div', { className: 'fl-dim', style: { padding: '10px 9px', fontSize: 12 } }, '没有匹配的厂商') : null,
          groups.map((g, gi) => [
            g.name ? h('div', { key: `g${gi}`, className: 'fl-dd-group' }, g.name) : null,
            ...g.items.map((o) => h('div', {
              key: o.value, className: 'fl-dd-item', role: 'option', 'data-on': o.value === value ? '1' : '0',
              'aria-selected': o.value === value,
              onClick: () => pick(o.value),
            },
              h('span', { className: 'fl-dd-name' }, o.label),
              o.tag ? h('span', { className: 'fl-dd-tag' }, o.tag) : null)),
          ])) : null);
    }

    // ── 分支：渠道 ──
    /** 一个厂商目录超过这个数就不默认全勾：351 个模型全选进渠道没人会看，让用户自己挑 */
    const AUTO_PICK_MAX = 12;
    const parseModels = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

    /**
     * 模型勾选器：和「模型」输入框共用一份数据（逗号分隔的字符串），
     * 所以手改输入框、点勾选、预设填充三者永远一致。
     */
    function ModelPicker({ models = [], value, onChange }) {
      const [q, setQ] = React.useState('');
      const picked = new Set(parseModels(value));
      const kw = q.trim().toLowerCase();
      const matched = kw ? models.filter((m) => `${m.id} ${m.name}`.toLowerCase().includes(kw)) : models;
      const shown = matched.slice(0, 240);                     // 350+ 个模型一次全画没必要
      const toggle = (id) => {
        const next = new Set(picked);
        if (next.has(id)) next.delete(id); else next.add(id);
        onChange([...next].join(','));
      };
      return h('div', { className: 'fl-picker' },
        h('div', { className: 'fl-picker-h' },
          h('span', null, `目录里有 ${models.length} 个模型，已选 `, h('b', null, String(picked.size))),
          h('span', { style: { flex: 1 } }),
          h(Search, { value: q, onChange: setQ, placeholder: '筛选模型…', width: 150 }),
          h(Btn, { sm: true, onClick: () => onChange([...new Set([...picked, ...shown.map((m) => m.id)])].join(',')) }, '全选'),
          h(Btn, { sm: true, onClick: () => onChange('') }, '清空')),
        h('div', { className: 'fl-picker-list' }, shown.map((m) => h('label', {
          key: m.id, className: 'fl-picker-row', 'data-on': picked.has(m.id) ? '1' : '0', title: m.id,
        },
          h('input', { type: 'checkbox', checked: picked.has(m.id), onChange: () => toggle(m.id) }),
          h('span', { className: 'fl-picker-name' }, m.name),
          h('span', { className: 'fl-picker-id' }, m.id)))),
        matched.length > shown.length
          ? h('div', { className: 'fl-dim', style: { fontSize: 11, marginTop: 7 } },
              `还有 ${matched.length - shown.length} 个没列出来，用上面的筛选缩小范围`)
          : null);
    }

    function ChannelsBranch({ team, reload, can, perms, state }) {
      const { busy, msg, run } = useWriter(state);
      const mayWrite = can('channels:write');
      const [form, setForm] = React.useState({ name: '', type: 'deepseek', baseURL: 'https://api.deepseek.com', apiKey: '', models: '' });
      const [confirmDel, setConfirmDel] = React.useState(null);
      const [q, setQ] = React.useState('');
      // 厂商预设来自 DSH 自带的模型目录（插件从宿主安装里读，见 src/vendor-presets.mjs）
      const [vendors, setVendors] = React.useState(null);
      const [presetId, setPresetId] = React.useState('');
      React.useEffect(() => {
        let alive = true;
        fetch('/api/dsh-fleet/vendors', { credentials: 'same-origin' })
          .then((r) => r.json()).then((b) => { if (alive) setVendors(b); })
          .catch((e) => { if (alive) setVendors({ ok: false, error: String(e), presets: [] }); });
        return () => { alive = false; };
      }, []);
      const presets = (vendors && vendors.presets) || [];
      const preset = presets.find((p) => p.id === presetId) || null;
      const applyPreset = (id) => {
        setPresetId(id);
        const p = presets.find((x) => x.id === id);
        if (!p) return;                                        // 选回「自定义」时不动用户已经填好的内容
        setForm((f) => ({
          ...f,
          name: p.name, type: p.channelType, baseURL: p.baseURL,
          models: p.modelCount <= AUTO_PICK_MAX ? p.models.map((m) => m.id).join(',') : '',
        }));
      };
      const all = team.channels || [];
      const kw = q.trim().toLowerCase();
      const shown = kw ? all.filter((c) => `${c.name} ${c.type} ${c.models}`.toLowerCase().includes(kw)) : all;
      const enabled = all.filter((c) => c.status === 1);
      const covered = new Set(all.flatMap((c) => parseModels(c.models)));
      const withBal = enabled.filter((c) => c.balance != null);
      const lowBal = withBal.filter((c) => Number(c.balance) <= 0);
      const balRows = [...withBal].sort((a, b) => Number(b.balance) - Number(a.balance))
        .map((c) => ({ label: c.name, value: Number(c.balance), color: Number(c.balance) <= 0 ? '#FF453A' : '#30D158' }));
      const balanceFmt = (v) => {
        const c = withBal.find((x) => Number(x.balance) === Number(v));
        return upstreamMoney(v, c ? c.currency : withBal[0] && withBal[0].currency);
      };

      const create = async () => {
        if (!form.name || !form.baseURL || !form.apiKey) return;
        const r = await run({ action: 'create-channel', channel: { ...form, models: parseModels(form.models) } }, `已新增渠道 ${form.name}`);
        if (r) { setForm({ name: '', type: 'deepseek', baseURL: 'https://api.deepseek.com', apiKey: '', models: '' }); setPresetId(''); }
      };

      return h('div', null,
        h(StatRow, null,
          h(Stat, { k: '上游渠道', v: String(all.length), sub: `${enabled.length} 个启用 · ${all.length - enabled.length} 个停用` }),
          h(Stat, { k: '覆盖模型', v: String(covered.size), sub: [...covered].slice(0, 3).join('、') || '—' }),
          h(Stat, {
            k: '上游余额', v: withBal.length ? upstreamMoney(withBal[0].balance, withBal[0].currency) : '—',
            tone: lowBal.length ? '#FF453A' : null,
            sub: lowBal.length ? `${lowBal.map((c) => c.name).join('、')} 余额已耗尽` : (withBal[0] ? withBal[0].name : '查不到'),
          })),
        withBal.length ? h(Card, { title: '上游余额', sub: '按上游自己的币种，网关不做换算' },
          h(RankBars, { rows: balRows, format: balanceFmt, barColor: '#30D158' })) : null,
        h(Card, {
          title: '渠道列表',
          sub: '优先级高者优先，同档按权重随机',
          right: h(Search, { value: q, onChange: setQ, placeholder: '搜索渠道 / 模型…' }),
        },
          h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null,
              h('th', null, '名称'), h('th', null, '类型'), h('th', null, '提供的模型'),
              h('th', null, '状态'), h('th', { className: 'num' }, '余额'), h('th', { className: 'num' }, '优先级'), h('th', null, ''))),
            h('tbody', null, shown.length === 0
              ? h('tr', null, h('td', { colSpan: 7 }, h(Empty, null, all.length ? '没有匹配的渠道' : '还没有上游渠道 —— 用下面的表单加第一个')))
              : shown.map((c) => h('tr', { key: c.id },
                  h('td', { className: 'tight' }, h('strong', { style: { fontWeight: 620 } }, c.name)),
                  h('td', { className: 'tight' }, h('span', { className: 'fl-pill fl-neutral' }, c.type)),
                  h('td', null, h('span', { className: 'fl-mono' }, c.models || '—')),
                  h('td', null, c.status === 1
                    ? h('span', { className: 'fl-pill fl-ok' }, '启用')
                    : h('span', { className: 'fl-pill fl-neutral' }, '停用')),
                  h('td', { className: 'num' }, c.status !== 1
                    ? h('span', { className: 'fl-dim' }, '—')
                    : (c.balance == null
                        ? h('span', { className: 'fl-dim', title: c.error || '' }, '查不到')
                        : h('span', { style: Number(c.balance) <= 0 ? { color: '#FF453A', fontWeight: 620 } : null },
                            upstreamMoney(c.balance, c.currency)))),
                  h('td', { className: 'num' }, String(c.priority ?? 0)),
                  h('td', { className: 'tight', style: { textAlign: 'right', paddingRight: 0 } },
                    h(Btn, {
                      sm: true, disabled: busy || !mayWrite, title: mayWrite ? '' : '需要「管渠道」权限',
                      onClick: () => void run({ action: 'update-channel', id: c.id, patch: { status: c.status === 1 ? 2 : 1 } },
                        c.status === 1 ? `${c.name} 已停用` : `${c.name} 已启用`),
                    }, c.status === 1 ? '停用' : '启用'),
                    ' ',
                    confirmDel === c.id
                      ? h(Btn, { sm: true, variant: 'danger', disabled: busy, onClick: () => void run({ action: 'delete-channel', id: c.id }, `${c.name} 已删除`) }, '确认删除')
                      : h(Btn, { sm: true, onClick: () => setConfirmDel(c.id) }, '删除')))))),
          h(Note, { msg })),
        h(Card, {
          title: '新增上游',
          sub: vendors && vendors.ok === false ? `读不到 DSH 的模型目录：${vendors.error}` : '预设取自 DSH 自带的模型目录',
        },
          h('div', { className: 'fl-toolbar' },
            h('span', { className: 'fl-inline', style: { fontSize: 12 } }, '模型供应商'),
            h(Dropdown, {
              value: presetId,
              onChange: applyPreset,
              placeholder: '自定义',
              searchPlaceholder: '筛选厂商…',
              width: 292,
              options: [
                { value: '', label: '自定义' },
                ...presets.filter((p) => p.compat).map((p) => ({
                  value: p.id, label: p.name, tag: `${p.modelCount} 个模型`, group: 'OpenAI 兼容 · 网关可直接转发',
                })),
                ...presets.filter((p) => !p.compat).map((p) => ({
                  value: p.id, label: p.name, tag: p.api || '—', group: '目录里是别的协议 · 加了未必通',
                })),
              ],
            }),
            vendors === null ? h('span', { className: 'fl-dim', style: { fontSize: 11.5 } }, '读取模型目录…') : null),
          preset ? h('div', { className: 'fl-endpoint' },
            `网关会请求 POST ${preset.endpoint}`,
            preset.needsTemplate ? h('span', { style: { color: 'var(--warn)' } }, '　地址里还有 {…} 占位符，要自己补全') : null,
            preset.pathSuspect ? h('span', { style: { color: 'var(--warn)' } }, '　这个厂商的地址自带版本段，网关固定再拼一个 /v1 多半不是它的路径，加进来要先确认') : null,
            !preset.compat ? h('span', { style: { color: 'var(--warn)' } }, `　DSH 目录里这个厂商走的是 ${preset.api || '别的协议'}，自研网关只转发 OpenAI 兼容的 /v1/chat/completions`) : null) : null,
          h('div', { className: 'fl-form' },
            h('label', null, '名称'), h('input', { className: 'fl-in', value: form.name, onChange: (e) => setForm({ ...form, name: e.target.value }) }),
            h('label', null, '类型'), h('select', { className: 'fl-sel', value: form.type, onChange: (e) => setForm({ ...form, type: e.target.value }) },
              h('option', { value: 'deepseek' }, 'deepseek（可查余额）'), h('option', { value: 'openai' }, 'openai 兼容')),
            h('label', null, 'Base URL'), h('input', { className: 'fl-in', value: form.baseURL, onChange: (e) => setForm({ ...form, baseURL: e.target.value }) }),
            h('label', null, 'API Key'), h('input', { className: 'fl-in', type: 'password', value: form.apiKey, onChange: (e) => setForm({ ...form, apiKey: e.target.value }) }),
            h('label', null, '模型'), h('input', {
              className: 'fl-in', placeholder: '逗号分隔，如 deepseek-flash', value: form.models,
              onChange: (e) => setForm({ ...form, models: e.target.value }),
            }),
            h('span', null), h('span', null)),
          preset && preset.models.length
            ? h(ModelPicker, {
                models: preset.models, value: form.models,
                onChange: (v) => setForm((f) => ({ ...f, models: v })),
              })
            : null,
          h('div', { className: 'fl-actions' },
            h(Btn, { variant: 'primary', disabled: busy || !mayWrite || !form.name || !form.baseURL || !form.apiKey, title: mayWrite ? '' : '需要「管渠道」权限', onClick: () => void create() },
              busy ? [h('span', { className: 'fl-spin', key: 's' }), '提交中…'] : '新增渠道'),
            h('span', { className: 'fl-dim', style: { fontSize: 11.5 } }, 'Base URL 填到 API 根即可，网关自己拼 /v1/chat/completions')),
          h('div', { className: 'fl-dim', style: { marginTop: 10, fontSize: 11.5 } },
            '停用或删除渠道，它提供的模型会从各台 dsh 的模型列表里消失（插件下一轮同步跟着收敛）；模型若因此没价，调用会被网关直接拒绝。')));
    }

    // 临时交付结果由团队状态 module 持有；有 keys:write 时仍可通过管理界面再次查看密钥。
    function Issued({ data, onClose }) {
      const [copied, setCopied] = React.useState('');
      const copy = async (what, text) => {
        try { await navigator.clipboard.writeText(text); setCopied(what); window.setTimeout(() => setCopied(''), 1600); }
        catch { setCopied(''); }
      };
      const cmd = `fleet-agent enroll --key ${data.token}`;
      return h('div', { className: 'fl-issued' },
        h('div', { className: 'fl-issued-h' },
          `${data.username} 的网关密钥`,
          h('span', { className: 'fl-pill fl-warn' }, '请妥善交付'),
          h('span', { style: { flex: 1 } }),
          h(Btn, { sm: true, onClick: onClose }, '知道了，关掉')),
        h('div', { className: 'fl-issued-row' },
          h('span', { className: 'fl-issued-k' }, '网关密钥'),
          h('span', { className: 'fl-issued-v' }, data.token),
          h(Btn, { sm: true, onClick: () => void copy('key', data.token) }, copied === 'key' ? '已复制' : '复制')),
        h('div', { className: 'fl-issued-cmd' },
          h('span', null, 'fleet-agent enroll --key DFK1-…'),
          h(Btn, { sm: true, onClick: () => void copy('cmd', cmd) }, copied === 'cmd' ? '已复制命令' : '复制命令')),
        h('div', { className: 'fl-issued-hint' },
          '这一串**自带控制面地址**，也绑定了这个成员的身份：他在插件的「团队网关」页粘进去就接上了，'
          + '不需要账号密码、也不需要注册码。删掉这串密钥 = 立刻切断他的接入。'));
    }

    function KeyManagementDialog({ employee, gatewayKey, blocked, mayKeys, busy, msg, run, reissue, issued, clearIssued, returnFocusTo, onClose }) {
      const dialogRef = React.useRef(null);
      const titleId = React.useRef(nextUid()).current;
      const [showToken, setShowToken] = React.useState(false);
      const [confirmDelete, setConfirmDelete] = React.useState(false);
      const [copied, setCopied] = React.useState(false);
      React.useEffect(() => {
        const dialog = dialogRef.current;
        dialog.showModal();
        return () => {
          if (dialog.open) dialog.close();
          if (returnFocusTo?.isConnected) returnFocusTo.focus();
        };
      }, []);
      React.useEffect(() => { setShowToken(false); setConfirmDelete(false); setCopied(false); }, [gatewayKey?.id, gatewayKey?.token, gatewayKey?.pending_action]);
      const copy = async () => {
        try { await navigator.clipboard.writeText(gatewayKey.token); setCopied(true); }
        catch { setCopied(false); }
      };
      const key = gatewayKey;
      const pending = Boolean(key?.pending_action);
      const stopped = Boolean(key?.revoked_at);
      const keyStatus = !key ? '未签发' : pending ? 'Gateway 吊销未完成' : stopped ? '已停用' : '有效';
      const mutationBlocked = busy || !mayKeys || Boolean(key && blocked);
      const issuedHere = mayKeys && issued?.employeeId === employee.id && key?.token === issued.token && !pending;
      return h('dialog', {
        className: 'fl-dialog', ref: dialogRef, 'aria-labelledby': titleId,
        onCancel: (event) => { event.preventDefault(); if (!busy) onClose(); },
      },
        h('div', { className: 'fl-dialog-head' },
          h('div', null, h('h2', { id: titleId }, '网关密钥管理'), h('p', null, `${employee.name || employee.username} · @${employee.username}`)),
          h(Btn, { sm: true, disabled: busy, 'aria-label': '关闭密钥管理', autoFocus: true, onClick: onClose }, h(FleetIcon, { name: 'close', size: 18 }))),
        !mayKeys ? h(Note, { msg: { bad: true, text: '需要「管密钥与权限」权限。' } }) : h(React.Fragment, null,
          h('div', { className: 'fl-rows' },
            h(Row, { k: '密钥状态' }, h('span', { className: `fl-pill ${pending ? 'fl-warn' : stopped || !key ? 'fl-neutral' : 'fl-ok'}` }, keyStatus)),
            key ? h(Row, { k: '密钥 ID', v: `#${key.id}` }) : null),
          blocked && key ? h('p', { className: 'fl-key-notice' }, blocked) : null,
          h('div', { className: 'fl-key-actions' },
            key ? h('div', { className: 'fl-key-action' }, h('div', null, h('strong', null, '查看与复制'), h('p', null, '将接入密钥交付给这位成员，用于其设备入网。')),
              h(Btn, { sm: true, disabled: busy || pending || !key.token, title: pending ? '等待 Gateway 吊销完成' : !key.token ? '当前接口未返回密钥' : '', onClick: () => { setShowToken((value) => !value); setCopied(false); } }, showToken ? '隐藏密钥' : '查看密钥')) : null,
            showToken && key?.token && !pending ? h('div', { className: 'fl-key-reveal' }, h('code', null, key.token), h(Btn, { sm: true, onClick: () => void copy() }, copied ? '已复制' : '复制密钥')) : null,
            h('div', { className: 'fl-key-action' }, h('div', null, h('strong', null, key ? '重建密钥' : '签发密钥'), h('p', null, key ? '使旧密钥及相关旧 Gateway 凭据失效，再交付新密钥。' : '为这位成员签发一把接入密钥。')),
              h(Btn, { sm: true, disabled: mutationBlocked, title: key ? blocked || '' : '', onClick: () => { setShowToken(false); setConfirmDelete(false); void reissue(employee); } }, key ? '重建密钥' : '签发密钥')),
            key ? h('div', { className: 'fl-key-action' }, h('div', null, h('strong', null, stopped ? '恢复接入' : '停用接入'), h('p', null, stopped ? '恢复后，成员需要重新 Enroll，取得新的 Gateway 凭据。' : '先使旧 Join Key 和 Device 失效，再吊销旧 Gateway 凭据。')),
              h(Btn, { sm: true, disabled: mutationBlocked, title: blocked || '', onClick: () => { setShowToken(false); setConfirmDelete(false); void run({ action: stopped ? 'reactivate-gateway-key' : 'deactivate-gateway-key', id: key.id }, stopped ? `${employee.username} 的密钥已恢复，请重新 Enroll 获取新的 Gateway 凭据` : `${employee.username} 的密钥已停用`); } }, stopped ? '恢复' : '停用')) : null,
            key ? h('div', { className: 'fl-key-action' }, h('div', null, h('strong', null, '删除密钥'), h('p', null, '永久删除这把密钥；以后接入需要重新签发。')),
              h(Btn, { sm: true, variant: 'danger', disabled: mutationBlocked, title: blocked || '', onClick: () => setConfirmDelete(true) }, '删除')) : null),
          confirmDelete && key ? h('div', { className: 'fl-key-confirm' },
            h('strong', null, `确认删除 ${employee.username} 的网关密钥？`), h('p', null, '此操作不可恢复。Gateway 吊销未完成时会保留进度并自动重试。'),
            h('div', { className: 'fl-actions' }, h(Btn, { variant: 'danger', disabled: mutationBlocked, onClick: async () => { setShowToken(false); const result = await run({ action: 'delete-gateway-key', id: key.id }, `${employee.username} 的网关密钥已删除，需要重新签发才能接入`); if (result) setConfirmDelete(false); } }, '确认永久删除'), h(Btn, { disabled: busy, onClick: () => setConfirmDelete(false) }, '取消'))) : null,
          issuedHere ? h(Issued, { data: issued, onClose: clearIssued }) : null,
          h(Note, { msg })),
        h('div', { className: 'fl-dialog-foot' }, h(Btn, { disabled: busy, onClick: onClose }, '完成')));
    }

    // ── 分支：成员与配额 ──
    function MembersBranch({ team, reload, can, perms, self, state }) {
      const cur = team.currency;
      // setMsg 也要拿：发放额度之后要自己拼一句说明（含累计已批），不能只靠 okText 那一句
      const { busy, msg, setMsg, run } = useWriter(state);
      const [draft, setDraft] = React.useState({});
      const [q, setQ] = React.useState('');
      const [member, setMember] = React.useState(() => {
        const progress = state.getSnapshot().creation;
        return { username: '', name: '', policyId: '', quotaUsd: '',
          ...(['key-failed', 'key-pending', 'key-blocked', 'uncertain'].includes(progress?.phase) ? progress.input : null) };
      });
      const { issued, creation } = state.getSnapshot();
      const [managedId, setManagedId] = React.useState(null);
      const manageButtonRef = React.useRef(null);
      const policies = team.policies || [];
      const rows = team.employees || [];
      // 分组定义来自 /api/admin/roles（读只要 view 权限），密钥来自 keys:write 那份 —— 两者分开取，
      // 否则没有 keys:write 的身份会连「权限组」下拉和管理员人数都算不出来。
      const roles = team.roles || [];
      const keys = (team.join && team.join.keys) || [];
      const keyOf = (e) => keys.find((k) => k.employee_id === e.id);
      const policyId = member.policyId || (policies[0] ? String(policies[0].id) : '');
      const mayWrite = can('members:write');
      const mayKeys = can('keys:write');
      const resuming = creation?.username === normalizeMemberUsername(member.username);
      // 「你自己」来自 /api/dsh-fleet/status（团队快照里没有身份）—— 两页共用同一处，守卫口径才不会两边漂。
      const selfUsername = (self && self.auth && self.auth.employee) || null;
      const adminCount = adminCountOf(rows, roles);

      const createMember = async () => {
        const result = await state.createMember({ ...member, policyId: Number(policyId), quotaUsd: Number(member.quotaUsd) || 0 });
        if (result) setMember({ username: '', name: '', policyId: '', quotaUsd: '' });
      };
      const reissueKey = (employee) => state.issueKey(employee, Boolean(keyOf(employee)));
      const snapOf = new Map((team.quota || []).map((b) => [b.username, b]));
      const kw = q.trim().toLowerCase();
      const shown = kw ? rows.filter((e) => e.username.toLowerCase().includes(kw)) : rows;
      const totals = team.totals;
      const up = (team.channels || []).find((c) => c.balance != null);
      const spend = rows.map((e) => { const b = snapOf.get(e.username); return (b && b.usage && b.usage.month && b.usage.month.usedQuota) || 0; });
      const spendMax = Math.max(...spend, 0);
      const managed = rows.find((e) => e.id === managedId);
      const managedKey = managed ? keyOf(managed) : null;
      const managedBlocked = managedKey?.pending_action ? 'Gateway 吊销未完成，正在自动重试' : managed ? keyGuardReason(selfUsername === managed.username, Boolean(roles.find((r) => r.id === managed.role_id)?.is_admin), adminCount) : null;

      return h('div', null,
        h(StatRow, null,
          h(Stat, { k: '成员', v: String(rows.length) }),
          h(Stat, {
            k: '本月用量', v: totals && totals.usage && totals.usage.month ? money(totals.usage.month.usedQuota, cur) : '—',
            sub: totals && totals.quota ? `已批 ${money(totals.quota.grantedQuota, cur)} · 剩余 ${money(totals.quota.remainingQuota, cur)}` : null,
            spark: spend.length && spendMax > 0 ? spend : null, sparkColor: '#0A84FF',
          }),
          h(Stat, {
            k: '今日用量', v: totals && totals.usage && totals.usage.day ? money(totals.usage.day.usedQuota, cur) : '—',
            sub: totals && totals.usage && totals.usage.day ? `${totals.usage.day.requests ?? 0} 次请求` : null,
          }),
          h(Stat, { k: '管理员', v: `${adminCount} 人`, sub: '至少保留一个', tone: adminCount === 0 ? '#FF453A' : null })),
        issued && mayKeys && !(managed && issued.employeeId === managed.id) ? h(Issued, { data: issued, onClose: state.dismissIssued }) : null,
        managed ? h(KeyManagementDialog, { key: managed.id, employee: managed, gatewayKey: managedKey, blocked: managedBlocked, mayKeys, busy, msg, run, reissue: reissueKey, issued, clearIssued: state.dismissIssued, returnFocusTo: manageButtonRef.current, onClose: () => setManagedId(null) }) : null,
        h(Card, {
          title: '成员与配额',
          sub: '一个成员一串网关密钥；删了那串，他就接不进来了',
          right: h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h(Search, { value: q, onChange: setQ, placeholder: '搜索成员…', width: 160 }),
            h(Btn, {
              sm: true, disabled: busy || !mayWrite, title: mayWrite ? '' : '需要「额度管理」权限',
              onClick: () => void run({ action: 'reconcile' }, '已把当前策略推到网关侧令牌'),
            }, busy ? [h('span', { className: 'fl-spin', key: 's' }), '推送中…'] : '立即同步到网关')),
        },
          h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null,
              h('th', null, '成员'), h('th', null, '权限组'), h('th', null, '网关密钥'),
              h('th', null, '本月用量'), h('th', null, '额度（发放在这）'), h('th', { className: 'num' }, '网关 ID'))),
            h('tbody', null, shown.length === 0
              ? h('tr', null, h('td', { colSpan: 6 }, h(Empty, null, rows.length ? '没有匹配的成员' : '还没有成员 —— 用下面的「新增成员」建第一个')))
              : shown.map((e) => {
                  const snap = snapOf.get(e.username) || {};
                  const quota = snap.quota ?? null;
                  const usage = snap.usage ?? null;
                  const month = usage ? usage.month : null;
                  const ratio = quotaRatio(quota);
                  const isSelf = selfUsername === e.username;
                  return h('tr', { key: e.id },
                    h('td', { className: 'tight' }, h('strong', { style: { fontWeight: 620 } }, e.name && e.name !== e.username ? e.name : e.username),
                      isSelf ? h('span', { className: 'fl-dim', style: { marginLeft: 6, fontSize: 11 } }, '（你自己）') : null,
                      h('div', { className: 'fl-mono fl-dim' }, e.username)),
                    h('td', null, h(MemberRoleSelect, {
                      employee: e, roles, adminCount, mayWrite: mayKeys, selfUsername, busy, run,
                    })),
                    h('td', { className: 'tight' },
                      h(Btn, { sm: true, disabled: !mayKeys, title: mayKeys ? '' : '需要「管密钥与权限」权限', 'aria-label': `管理 ${e.username} 的网关密钥`, onClick: (event) => { manageButtonRef.current = event.currentTarget; setMsg(null); setManagedId(e.id); } }, '管理')),
                    h('td', { style: { minWidth: 170 } }, month
                      ? h('div', null,
                          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', fontVariantNumeric: 'tabular-nums' } },
                            h('span', null, money(month.usedQuota, cur)),
                            quota ? h('span', { className: `fl-pill ${quotaColor(quota) === '#FF453A' ? 'fl-bad' : 'fl-neutral'}` }, quotaPct(quota)) : null),
                          h('div', { className: 'fl-rank-bar', style: { marginTop: 6, height: 6, maxWidth: 170 } },
                            h('i', { style: { width: `${ratio * 100}%`, background: quotaColor(quota) } })))
                      : h('span', { className: 'fl-dim' }, '—')),
                    h('td', { style: { minWidth: 168 } },
                      h('div', { style: { display: 'flex', gap: 7, alignItems: 'center' } },
                        h('input', {
                          className: 'fl-in', style: { width: 66 }, type: 'number', placeholder: '如 5',
                          value: draft[e.id] || '', disabled: busy || !mayWrite,
                          onChange: (ev) => setDraft({ ...draft, [e.id]: ev.target.value }),
                        }),
                        h('span', { className: 'fl-dim', style: { fontSize: 11 } }, '美元'),
                        h(Btn, {
                          sm: true, disabled: busy || !mayWrite || !(Number(draft[e.id]) > 0),
                          onClick: async () => {
                            const usd = Number(draft[e.id]);
                            const r = await run({ action: 'grant-quota', employeeId: e.id, usd }, null);
                            if (!r) return;
                            setDraft({ ...draft, [e.id]: '' });
                            // 发放动的是**网关账号上的额度**（唯一的硬闸门）—— 结果必须说清楚，
                            // 否则用户看不到数字变化会以为没生效。
                            setMsg({ text: `${e.username} 已加 ${moneyUsd(usd, cur)} → 累计已批 ${moneyUsd(r.employee?.quota_granted_usd, cur)}（网关账号上的额度，硬闸门）` });
                          },
                        }, '发放')),
                      quota ? h('div', { className: 'fl-dim', style: { fontSize: 11, marginTop: 6, fontVariantNumeric: 'tabular-nums' } },
                        `已批 ${money(quota.grantedQuota, cur)} · 剩余 ${money(Math.max(0, quota.grantedQuota - quota.usedQuota), cur)}`)
                        : h('div', { className: 'fl-dim', style: { fontSize: 11, marginTop: 6 } }, '还没发过额度')),
                    h('td', { className: 'num' }, `#${e.gateway_user_id ?? '—'}`));
                })),
          h(Note, { msg })),
        h(Card, {
          id: 'fl-create-member', title: '新增成员',
          sub: mayKeys ? '创建成员后签发入网密钥；签发失败可以继续完成。' : '创建成员后，请由有管密钥权限的管理员签发入网密钥。',
          right: mayWrite ? null : h('span', { className: 'fl-pill fl-neutral' }, '需要「额度管理」权限'),
        },
          h('div', { className: 'fl-form' },
            h('label', null, '用户名'), h('input', {
              className: 'fl-in', placeholder: '如 zhangsan（会被规范成 a-z0-9_-）', disabled: !mayWrite,
              value: member.username, onChange: (e) => setMember({ ...member, username: e.target.value }),
            }),
            h('label', null, '显示名'), h('input', {
              className: 'fl-in', placeholder: '可留空，默认同用户名', disabled: !mayWrite,
              value: member.name, onChange: (e) => setMember({ ...member, name: e.target.value }),
            }),
            h('label', null, '策略'), h('select', {
              className: 'fl-sel', value: policyId, disabled: !mayWrite,
              onChange: (e) => setMember({ ...member, policyId: e.target.value }),
            }, policies.map((p) => h('option', { key: p.id, value: p.id }, `${p.name}（${modeName(p.model_mode)}）`))),
            h('label', null, '初始额度'), h('input', {
              className: 'fl-in', type: 'number', placeholder: '0（后面也能随时发）', disabled: !mayWrite,
              value: member.quotaUsd, onChange: (e) => setMember({ ...member, quotaUsd: e.target.value }),
            }),
            h('span', null), h('span', null)),
          h('div', { className: 'fl-actions' },
            h(Btn, { variant: 'primary', disabled: busy || !mayWrite || !member.username, onClick: () => void createMember() },
              busy ? [h('span', { className: 'fl-spin', key: 's' }), '提交中…'] : resuming && creation?.phase === 'key-failed' ? '继续签发密钥' : resuming && ['key-pending', 'key-blocked', 'uncertain'].includes(creation?.phase) ? '核实创建结果' : mayKeys ? '新增成员并签发密钥' : '新增成员')),
          h('div', { className: 'fl-dim', style: { marginTop: 10, fontSize: 11.5 } },
            '成员是「人」不是设备：同一个人换机器、加 profile 都还是这一个成员，各台设备各拿一枚子令牌，'
            + '用量与额度都记在这个成员名下。'))));
    }

    // ── 分支：权限组（一个成员属于一个权限组 = 一组权限点） ──
    // 先选择权限组，再查看它的权限或成员；密钥是独立凭据，在展开区保留原有操作。
    function PermissionsBranch({ team, reload, can, perms, self, state }) {
      const { busy, msg, run } = useWriter(state);
      const [newRole, setNewRole] = React.useState('');
      const [creating, setCreating] = React.useState(false);
      const [selectedId, setSelectedId] = React.useState(null);
      const [detailTab, setDetailTab] = React.useState('permissions');
      const [confirmRole, setConfirmRole] = React.useState(null);
      const createButtonRef = React.useRef(null);
      const [copied, setCopied] = React.useState('');
      const [confirmKey, setConfirmKey] = React.useState(null);
      const join = team.join || {};
      // 权限组清单只来自 /api/admin/roles（team.roles）；密钥那份响应里没有权限组了（#18）。
      const roles = team.roles || [];
      const keys = join.keys || [];
      const permDefs = team.permissions || [];
      const permissionLabels = {
        view: '看板权限',
        'audit:read': '审计权限',
        'members:write': '额度管理',
      };
      const rows = team.employees || [];
      const mayWrite = can('keys:write');
      // 「你自己」是谁在这个页面上很要紧：不能给自己降级（服务端也拦），得在被他锁住的那个下拉上说清。
      // 身份还没读回来时宁可先锁住 —— 认不出「你自己」就没法解释这条守卫，点下去只会撞服务端 400。
      const selfUsername = (self && self.auth && self.auth.employee) || null;
      // 两个「人数」口径不同、都各有出处：组内人数按成员表数（含已停用的人），
      // adminCount 跟服务端的守卫一致，只数 active 且有有效 Join Key 的管理员。
      const adminCount = adminCountOf(rows, roles);

      const copy = async (what, text) => {
        try { await navigator.clipboard.writeText(text); setCopied(what); window.setTimeout(() => setCopied(''), 1600); }
        catch { setCopied(''); }
      };
      const membersOf = (r) => rows.filter((e) => e.role_id === r.id);
      const keysOf = (e) => keys.filter((k) => k.employee_id === e.id);
      const selected = roles.find((r) => r.id === selectedId) || roles[0] || null;
      const selectedMembers = selected ? membersOf(selected) : [];
      const locked = Boolean(selected?.is_admin || selected?.builtin || !mayWrite);
      const selectRole = (id) => { setSelectedId(id); setConfirmRole(null); };
      const permissionGroups = [
        { title: '查看与审计', ids: ['view', 'audit:read'] },
        { title: '团队管理', ids: ['members:write', 'keys:write', 'plugins:approve'] },
        { title: '模型网关', ids: ['pricing:write', 'channels:write'] },
      ];
      const knownPermissions = new Set(permissionGroups.flatMap((group) => group.ids));
      const sections = [...permissionGroups.map((group) => ({ ...group, permissions: permDefs.filter((p) => group.ids.includes(p.id)) })),
        { title: '其他权限', permissions: permDefs.filter((p) => !knownPermissions.has(p.id)) }].filter((group) => group.permissions.length);
      const permissionCount = (role) => permDefs.filter((p) => role.perms.includes(p.id)).length;
      const roleGroups = [
        { title: '内置权限组', items: roles.filter((r) => r.builtin || r.is_admin) },
        { title: '自定义权限组', items: roles.filter((r) => !r.builtin && !r.is_admin) },
      ];
      const closeCreate = () => {
        setCreating(false);
        // 等按钮在下一次渲染中恢复可用后，再返回键盘焦点。
        requestAnimationFrame(() => createButtonRef.current?.focus());
      };
      // 勾权限：管理员组的权限锁死（它就是全部权限），内置权限组也不能删 —— 服务端另有一道同样的拒绝。
      const togglePerm = (role, perm) => {
        if (busy || role.is_admin || role.builtin || !mayWrite) return;
        const next = role.perms.includes(perm) ? role.perms.filter((x) => x !== perm) : [...role.perms, perm];
        void run({ action: 'update-role', id: role.id, perms: next }, `「${role.name}」的权限已更新`);
      };
      const createRole = async () => {
        if (busy || !mayWrite || !newRole.trim()) return;
        const result = await run({ action: 'create-role', name: newRole.trim(), perms: ['view'] }, `已建权限组「${newRole.trim()}」`);
        if (!result) return;
        setSelectedId(result.role?.id ?? result.id);
        setDetailTab('permissions'); setConfirmRole(null); setNewRole(''); closeCreate();
      };

      return h('div', null,
        h('div', { className: 'fl-role-heading' },
          h('div', null,
            h('h2', null, '权限组'),
            h('p', null, '选择权限组，查看它能做什么、有哪些成员。'),
            h('div', { className: 'fl-role-summary' },
              h('span', null, h('strong', null, String(roles.length)), ' 个权限组'),
              h('span', null, h('strong', null, String(rows.length)), ' 位成员'),
              h('span', null, h('strong', null, String(adminCount)), ' 位有效管理员'),
              adminCount === 0 ? h('span', { className: 'fl-pill fl-warn' }, '没有有效管理员') : null)),
          h(Btn, { variant: 'primary', disabled: busy || !mayWrite || creating,
            'aria-expanded': creating, 'aria-controls': 'fl-role-create',
            onClick: (event) => { createButtonRef.current = event.currentTarget; setCreating(true); } },
            h(FleetIcon, { name: 'plus', size: 16 }), '新建权限组')),
        creating ? h('form', { id: 'fl-role-create', className: 'fl-role-create',
          onSubmit: (event) => { event.preventDefault(); void createRole(); },
          onKeyDown: (event) => { if (event.key === 'Escape' && !busy) closeCreate(); } },
          h('label', { className: 'fl-field' }, '权限组名称',
            h('input', { className: 'fl-in', placeholder: '例如：财务', autoFocus: true, required: true,
              disabled: busy || !mayWrite, value: newRole, onChange: (event) => setNewRole(event.target.value) }),
            h('small', null, '默认授予「看板权限」，创建后可调整权限。')),
          h(Btn, { type: 'submit', variant: 'primary', disabled: busy || !mayWrite || !newRole.trim() }, busy ? '正在创建…' : '创建权限组'),
          h(Btn, { type: 'button', disabled: busy, onClick: closeCreate }, '取消')) : null,
        h('div', { role: msg?.bad ? 'alert' : 'status', 'aria-live': 'polite' }, h(Note, { msg })),
        roles.length === 0 ? h(Card, null,
          h('div', { className: 'fl-role-empty' }, h('strong', null, '还没有权限组'),
            h('p', null, mayWrite ? '新建一个权限组，为成员分配查看和管理权限。' : '请联系管理员创建权限组。')))
          : h('div', { className: 'fl-role-layout' },
            h('nav', { className: 'fl-role-nav', 'aria-label': '选择权限组' },
              roleGroups.map((group) =>
                h('section', { key: group.title }, h('h3', null, group.title),
                  group.items.length ? h('div', { className: 'fl-role-list' }, group.items.map((role) =>
                    h('button', { key: role.id, className: 'fl-role-option', 'aria-current': selected.id === role.id ? 'true' : undefined,
                      'aria-controls': 'fl-role-detail', onClick: () => selectRole(role.id) },
                      h('span', null, h('strong', null, role.name),
                        h('small', null, `${membersOf(role).length} 位成员 · ${permissionCount(role)} 项权限`)),
                      selected.id === role.id ? h(FleetIcon, { name: 'expand', size: 16 }) : null)))
                    : h('p', { className: 'fl-dim' }, '暂无自定义权限组')))),
            h('section', { id: 'fl-role-detail', className: 'fl-role-detail', 'aria-labelledby': 'fl-role-name' },
              h('label', { className: 'fl-field fl-role-picker' }, '选择权限组',
                h('select', { className: 'fl-sel', value: selected.id, onChange: (event) => selectRole(Number(event.target.value)) },
                  roleGroups.filter((group) => group.items.length).map((group) =>
                    h('optgroup', { label: group.title, key: group.title }, group.items.map((role) =>
                      h('option', { key: role.id, value: role.id }, `${role.name} · ${membersOf(role).length} 位成员`)))))),
              h('div', { className: 'fl-role-detail-head' },
                h('div', null,
                  h('div', { className: 'fl-role-detail-title' }, h('h3', { id: 'fl-role-name' }, selected.name),
                    h('span', { className: 'fl-pill fl-neutral' }, selected.is_admin ? '全部权限' : selected.builtin ? '内置' : '自定义')),
                  h('p', { className: 'fl-role-detail-meta' }, `${selectedMembers.length} 位成员 · 已授予 ${permissionCount(selected)} / ${permDefs.length} 项权限`)),
                !selected.builtin && !selected.is_admin && mayWrite ? h(Btn, {
                  sm: true, variant: 'danger', disabled: busy || selectedMembers.length > 0,
                  title: selectedMembers.length ? '请先将组内成员移到其他权限组，再删除此组。' : '删除这个空权限组',
                  onClick: () => setConfirmRole(selected.id),
                }, '删除权限组') : null),
              confirmRole === selected.id ? h('div', { className: 'fl-role-delete-confirm', role: 'alert' },
                h('span', null, `删除「${selected.name}」？此操作不可恢复。`),
                h(Btn, { sm: true, variant: 'danger', disabled: busy || selectedMembers.length > 0, onClick: async () => {
                  const result = await run({ action: 'delete-role', id: selected.id }, `权限组「${selected.name}」已删除`);
                  if (result) { setConfirmRole(null); setSelectedId(null); }
                } }, '确认删除'),
                h(Btn, { sm: true, disabled: busy, onClick: () => setConfirmRole(null) }, '取消')) : null,
              h('div', { className: 'fl-seg fl-role-tabs', role: 'tablist', 'aria-label': '权限组详情' },
                [{ id: 'permissions', label: '权限配置' }, { id: 'members', label: `组内成员 (${selectedMembers.length})` }].map((tab) =>
                  h('button', { key: tab.id, id: `fl-role-tab-${tab.id}`, className: 'fl-seg-btn', role: 'tab',
                    'aria-selected': detailTab === tab.id, 'aria-controls': `fl-role-panel-${tab.id}`, tabIndex: detailTab === tab.id ? 0 : -1,
                    onClick: () => setDetailTab(tab.id), onKeyDown: (event) => {
                      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                      event.preventDefault();
                      const next = event.key === 'Home' ? 'permissions' : event.key === 'End' ? 'members' : detailTab === 'permissions' ? 'members' : 'permissions';
                      setDetailTab(next); event.currentTarget.parentElement.querySelector(`#fl-role-tab-${next}`)?.focus();
                    } }, tab.label))),
              detailTab === 'permissions' ? h('div', { id: 'fl-role-panel-permissions', role: 'tabpanel', 'aria-labelledby': 'fl-role-tab-permissions',
                className: 'fl-role-permissions', 'aria-busy': busy },
                h('div', { className: 'fl-role-notice' },
                  h(FleetIcon, { name: locked ? 'lock' : 'info', size: 16 }),
                  h('p', null, selected.is_admin ? '管理员拥有全部权限，由系统维护，不能修改或删除。'
                    : selected.builtin ? '内置权限由系统维护，不能修改或删除。需要不同权限时，可新建自定义组。'
                    : !mayWrite ? '当前为只读模式。修改需要「管密钥与权限」权限。'
                    : '勾选后自动保存。组内成员在下一次同步（≤60 秒）后获得更新后的权限。')),
                sections.length ? sections.map((group) => h('fieldset', { key: group.title, className: 'fl-role-permission-section' },
                  h('legend', null, group.title),
                  h('div', { className: 'fl-role-permission-grid' }, group.permissions.map((permission) => {
                    const on = selected.perms.includes(permission.id);
                    return h(locked ? 'div' : 'label', { key: permission.id, className: 'fl-role-permission', 'data-locked': locked ? 'true' : undefined },
                      h('span', null, h('strong', null, permissionLabels[permission.id] ?? permission.label), h('small', null, permission.hint)),
                      locked ? h('span', { className: 'fl-role-permission-state', 'data-on': on ? 'true' : undefined },
                        h(FleetIcon, { name: on ? 'check' : 'minus', size: 15 }), on ? '已授予' : '未授予')
                        : h('input', { type: 'checkbox', checked: on, disabled: busy, onChange: () => togglePerm(selected, permission.id) }));
                  })))) : h(Empty, null, '暂无权限定义，请刷新页面重试。'),
                !selected.is_admin && !selected.builtin && mayWrite ? h('div', { className: 'fl-role-notice' },
                  h(FleetIcon, { name: 'info', size: 16 }), h('p', null, '「管密钥与权限」允许调整成员身份与权限，请谨慎授予。')) : null)
                : h('div', { id: 'fl-role-panel-members', role: 'tabpanel', 'aria-labelledby': 'fl-role-tab-members', className: 'fl-role-members' },
                  h('div', { className: 'fl-role-notice' }, h(FleetIcon, { name: 'team', size: 16 }),
                    h('p', null, '每位成员属于一个权限组；更换后在下一次同步（≤60 秒）生效，无需重新入网。')),
                  selectedMembers.length ? h('div', { className: 'fl-table-wrap' },
                    h('table', { className: 'fl-table' }, h('thead', null, h('tr', null,
                      h('th', null, '成员'), h('th', null, '网关密钥'), h('th', null, '更换权限组'))),
                      h('tbody', null, selectedMembers.map((employee) => h('tr', { key: employee.id },
                        h('td', null, h('strong', null, employee.name || employee.username),
                          selfUsername === employee.username ? h('span', { className: 'fl-dim' }, '（你自己）') : null,
                          h('div', { className: 'fl-dim' }, `@${employee.username}`)),
                        h('td', null, keysOf(employee).length ? `${keysOf(employee).length} 把` : '未签发'),
                        h('td', null, h(MemberRoleSelect, { employee, roles, adminCount, mayWrite, selfUsername, busy, run })))))))
                    : h('div', { className: 'fl-role-empty' }, h('strong', null, '这个权限组还没有成员'),
                        h('p', null, '在「成员与配额」中为成员选择此权限组，即可应用这里的权限。'))))),

        // 密钥是团队范围的独立凭据，不属于当前选中的权限组。
        h('details', { className: 'fl-role-keys' },
          h('summary', null, h('span', null, h('strong', null, `网关密钥 · ${keys.length} 把`),
            h('small', null, '团队全部密钥；仅用于入网，权限由成员所属权限组决定。')),
            h(FleetIcon, { name: 'down', size: 18 })),
        // ③ 密钥清单：凭据本身不带权限，所以这里没有「分组」
        h(Card, {
          title: '网关密钥',
          sub: '一串密钥 = 一个成员的入网凭据；它不带权限，能做什么由那个人属于哪个权限组决定',
          right: h('span', { className: 'fl-dim', style: { fontSize: 11.5 } }, '密钥串不在表里显示，点「复制」即可取到'),
        },
          h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null,
              h('th', null, '成员'), h('th', null, '备注'), h('th', { className: 'num' }, '用过'),
              h('th', { style: { paddingLeft: 14 } }, '状态'), h('th', null, ''))),
            h('tbody', null, keys.length === 0
              ? h('tr', null, h('td', { colSpan: 5 }, h(Empty, null, '还没有网关密钥 —— 去「成员与配额」给成员签一把')))
              : keys.map((k) => {
                  const ownerIsSelf = selfUsername && k.employee_username === selfUsername;
                  const owner = rows.find((e) => e.id === k.employee_id);
                  const ownerIsAdmin = Boolean(owner && roles.find((r) => r.id === owner.role_id)?.is_admin);
                  const guard = k.pending_action ? 'Gateway 吊销未完成，正在自动重试' : keyGuardReason(ownerIsSelf, ownerIsAdmin, adminCount);
                  return h('tr', { key: k.id },
                  h('td', { className: 'tight' }, h('strong', { style: { fontWeight: 620 } }, k.employee_username ?? '—'),
                    h('div', { className: 'fl-dim', style: { fontSize: 11 } }, `#${k.id}`)),
                  h('td', { className: 'tight' }, h('span', { className: 'fl-dim' }, k.label || '—')),
                  h('td', { className: 'num' }, String(k.used_count ?? 0)),
                  h('td', { className: 'tight', style: { paddingLeft: 14 } }, k.revoked_at
                    ? h('span', { className: 'fl-pill fl-neutral' }, k.pending_action ? 'Gateway 吊销未完成' : '已停用')
                    : h('span', { className: 'fl-pill fl-ok' }, '有效')),
                  h('td', { style: { textAlign: 'right', paddingRight: 0, whiteSpace: 'nowrap' } },
                    h(Btn, { sm: true, onClick: () => void copy(k.id, k.token) }, copied === k.id ? '已复制' : '复制'),
                    ' ',
                    // 日常动作是「停用 / 恢复」（可逆）；「删除」挪到危险区，确认文案写明不可恢复
                    h(Btn, {
                      sm: true, disabled: busy || !mayWrite || Boolean(guard), title: guard ?? '',
                      onClick: () => void run(
                        k.revoked_at
                          ? { action: 'reactivate-gateway-key', id: k.id }
                          : { action: 'deactivate-gateway-key', id: k.id },
                        k.revoked_at
                          ? `${k.employee_username ?? k.label} 的密钥已恢复，同一串又能入网`
                          : `${k.employee_username ?? k.label} 的密钥已停用，那台 dsh 会断开（恢复后同一串还能用）`),
                    }, k.revoked_at ? '恢复' : '停用'),
                    ' ',
                    confirmKey === k.id
                      ? h(Btn, { sm: true, variant: 'danger', disabled: busy || !mayWrite || Boolean(guard), title: guard ?? '', onClick: async () => {
                          await run({ action: 'delete-gateway-key', id: k.id }, `${k.employee_username ?? k.label} 的密钥已永久删除，他需要一串新的`);
                          setConfirmKey(null);
                        } }, '确认删除？不可恢复')
                      : h(Btn, {
                          sm: true, variant: 'danger', disabled: busy || !mayWrite || Boolean(guard), title: guard ?? '',
                          onClick: () => setConfirmKey(k.id),
                        }, '删除')));
                })))),
          h('div', { className: 'fl-dim', style: { marginTop: 10, fontSize: 11.5 } },
            '「停用」是日常动作：切断那台 dsh，但密钥留着 —— 点「恢复」后同一串又能入网。'
            + '「删除」不可恢复：那串密钥从此不存在，得在「成员与配额」重新签发一串才能接回来。')),
        );
    }

    // ── 分支：团队插件库（上传人人可做，审批要 plugins:approve） ──
    /** 文件 → base64（分块，别用 apply 一次性铺开，几十 MB 会炸栈） */
    const toBase64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
      return window.btoa(bin);
    };
    const sizeText = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');
    const PLUGIN_STATUS = {
      pending: { cls: 'fl-warn', text: '待审' },
      approved: { cls: 'fl-ok', text: '已上架' },
      rejected: { cls: 'fl-bad', text: '已驳回' },
    };

    function PluginsBranch({ can, perms }) {
      const [data, setData] = React.useState({ loading: true });
      const [form, setForm] = React.useState({ name: '', version: '', description: '' });
      const [file, setFile] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState(null);
      const [rejecting, setRejecting] = React.useState(null);
      const [rejectNote, setRejectNote] = React.useState('');
      const mayApprove = can('plugins:approve');

      const load = React.useCallback(async () => {
        try {
          const res = await fetch('/api/dsh-fleet/plugins', { credentials: 'same-origin' });
          setData({ loading: false, ...(await res.json()) });
        } catch (e) { setData({ loading: false, ok: false, error: String(e?.message ?? e) }); }
      }, []);
      React.useEffect(() => { void load(); }, [load]);

      const upload = async () => {
        if (!file || !form.name.trim()) return;
        setBusy(true); setNote(null);
        try {
          const buf = await file.arrayBuffer();
          if (buf.byteLength > (data.maxBytes ?? 32 * 1048576)) {
            setNote({ bad: true, text: `包太大：${sizeText(buf.byteLength)}，上限 ${sizeText(data.maxBytes ?? 32 * 1048576)}` });
            return;
          }
          const res = await fetch('/api/dsh-fleet/plugin-upload', {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: form.name.trim(), version: form.version.trim(), description: form.description.trim(),
              filename: file.name, data: toBase64(buf),
            }),
          });
          const r = await res.json();
          if (!r.ok) { setNote({ bad: true, text: r.error }); return; }
          setNote({ text: `已上传「${r.result.plugin.name}」${sizeText(r.result.plugin.size)}，等审批后对全团队可见` });
          setForm({ name: '', version: '', description: '' });
          setFile(null);
          await load();
        } catch (e) {
          setNote({ bad: true, text: String(e?.message ?? e) });
        } finally { setBusy(false); }
      };
      const review = async (p, approve, noteText) => {
        setBusy(true);
        try {
          const res = await fetch('/api/dsh-fleet/plugin-review', {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: p.id, approve, note: noteText ?? '' }),
          });
          const r = await res.json();
          if (!r.ok) { setNote({ bad: true, text: r.error }); return; }
          setNote({ text: `「${p.name}」已${approve ? '上架' : '驳回'}` });
          setRejecting(null); setRejectNote('');
          await load();
        } finally { setBusy(false); }
      };
      const remove = async (p) => {
        setBusy(true);
        try {
          const res = await fetch('/api/dsh-fleet/plugin-delete', {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: p.id }),
          });
          const r = await res.json();
          if (!r.ok) { setNote({ bad: true, text: r.error }); return; }
          setNote({ text: `「${p.name}」已删除` });
          await load();
        } finally { setBusy(false); }
      };

      if (data.loading) return h(Card, null, h('div', { className: 'fl-dim' }, '读取中…'));
      if (data.ok === false) {
        return h(Card, { title: '团队插件库', right: h('span', { className: 'fl-pill fl-warn' }, '不可用') },
          h('div', { className: 'fl-dim', style: { fontSize: 12 } }, data.error || '本机还没入网，先用网关密钥接入'));
      }
      const list = data.plugins || [];
      const approved = list.filter((p) => p.status === 'approved');
      const pending = list.filter((p) => p.status === 'pending');
      const mine = list.filter((p) => p.uploader === data.me);

      return h('div', null,
        h(StatRow, null,
          h(Stat, { k: '已上架', v: String(approved.length), sub: '全团队可见可下载' }),
          h(Stat, { k: '待审', v: String(pending.length), sub: data.canApprove ? '等你审' : '等管理员审' }),
          h(Stat, { k: '我上传的', v: String(mine.length), sub: data.me ? `上传者 ${data.me}` : null }),
          h(Stat, {
            k: '审批权限', v: mayApprove ? '有' : '无',
            tone: mayApprove ? '#30D158' : null,
            sub: mayApprove ? '通过 / 驳回' : '上传不需要权限，审批才要',
          })),
        h(Card, { title: '上传插件', sub: '谁都能上传；审批通过后全团队可见' },
          h('div', { className: 'fl-form' },
            h('label', null, '插件包'), h('input', {
              className: 'fl-in', type: 'file', accept: '.tgz,.tar.gz,.zip', disabled: busy,
              onChange: (e) => setFile(e.target.files && e.target.files[0] ? e.target.files[0] : null),
            }),
            h('label', null, '名称'), h('input', {
              className: 'fl-in', placeholder: '如 dsh-passwords', value: form.name, disabled: busy,
              onChange: (e) => setForm({ ...form, name: e.target.value }),
            }),
            h('label', null, '版本'), h('input', {
              className: 'fl-in', placeholder: '如 1.2.0', value: form.version, disabled: busy,
              onChange: (e) => setForm({ ...form, version: e.target.value }),
            }),
            h('label', null, '说明'), h('input', {
              className: 'fl-in', placeholder: '一句话说清它是干嘛的（审批的人会看）', value: form.description, disabled: busy,
              onChange: (e) => setForm({ ...form, description: e.target.value }),
            }),
            h('span', null), h('span', null)),
          h('div', { className: 'fl-actions' },
            h(Btn, { variant: 'primary', disabled: busy || !file || !form.name.trim(), onClick: () => void upload() },
              busy ? [h('span', { className: 'fl-spin', key: 's' }), '上传中…'] : '上传'),
            file ? h('span', { className: 'fl-dim', style: { fontSize: 11.5 } }, `${file.name} · ${sizeText(file.size)}`) : null),
          h(Note, { msg: note }),
          h('div', { className: 'fl-dim', style: { marginTop: 10, fontSize: 11.5 } },
            `只收 .tgz / .tar.gz / .zip，单个上限 ${sizeText(data.maxBytes ?? 32 * 1048576)}；`
            + '待审的包只有你和审批者能取，通过之后全团队可见。')),
        h(Card, {
          title: '插件列表',
          sub: '按上传时间倒序',
          right: h('span', { className: 'fl-dim', style: { fontSize: 11.5 } },
            (data.hidden ?? 0) > 0 ? `另有 ${data.hidden} 条待审（不是你传的，看不到）` : ''),
        },
          h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null,
              h('th', null, '插件'), h('th', null, '版本'), h('th', null, '上传者'),
              h('th', { className: 'num' }, '大小'), h('th', null, '状态'), h('th', { className: 'num' }, '下载'),
              h('th', null, ''))),
            h('tbody', null, list.length === 0
              ? h('tr', null, h('td', { colSpan: 7 }, h(Empty, null, '库里还没有插件 —— 用上面的表单传第一个')))
              : list.map((p) => {
                  const st = PLUGIN_STATUS[p.status] ?? { cls: 'fl-neutral', text: p.status };
                  const mineRow = p.uploader === data.me;
                  return h('tr', { key: p.id },
                    h('td', null, h('strong', { style: { fontWeight: 620 } }, p.name),
                      p.description ? h('div', { className: 'fl-dim', style: { fontSize: 11 } }, p.description) : null),
                    h('td', { className: 'tight' }, p.version || '—'),
                    h('td', { className: 'tight' }, p.uploader, mineRow ? h('span', { className: 'fl-dim', style: { fontSize: 11 } }, ' ·你') : null),
                    h('td', { className: 'num' }, sizeText(p.size)),
                    h('td', null, h('span', { className: `fl-pill ${st.cls}` }, st.text),
                      p.status === 'rejected' && p.reviewNote ? h('div', { className: 'fl-dim', style: { fontSize: 11 } }, p.reviewNote) : null),
                    h('td', { className: 'num' }, String(p.downloads ?? 0)),
                    h('td', { className: 'tight', style: { textAlign: 'right', paddingRight: 0, whiteSpace: 'nowrap' } },
                      h('a', {
                        className: 'fl-btn fl-btn-sm', style: { textDecoration: 'none' },
                        href: `/api/dsh-fleet/plugin-file?id=${p.id}`, download: p.filename,
                      }, '下载'),
                      mayApprove && p.status !== 'approved' ? ' ' : null,
                      mayApprove && p.status !== 'approved'
                        ? h(Btn, { sm: true, disabled: busy, onClick: () => void review(p, true) }, '通过') : null,
                      mayApprove && p.status !== 'rejected' ? ' ' : null,
                      mayApprove && p.status !== 'rejected'
                        ? (rejecting === p.id
                            ? h(Btn, { sm: true, variant: 'danger', disabled: busy, onClick: () => void review(p, false, rejectNote) }, '确认驳回')
                            : h(Btn, { sm: true, onClick: () => { setRejecting(p.id); setRejectNote(''); } }, '驳回')) : null,
                      (mineRow || mayApprove) ? ' ' : null,
                      (mineRow || mayApprove)
                        ? h(Btn, { sm: true, disabled: busy, onClick: () => void remove(p) }, '删除') : null));
                }))),
          rejecting !== null
            ? h('div', { className: 'fl-actions' },
                h('span', { className: 'fl-dim', style: { fontSize: 11.5 } }, '驳回理由'),
                h('input', {
                  className: 'fl-in', placeholder: '写给上传者看（可留空）', style: { minWidth: 260 },
                  value: rejectNote, onChange: (e) => setRejectNote(e.target.value),
                })) : null));
    }

    // 页面分支：加功能往这里加一项。`perm` 是「能看到这一页」需要的权限点，
    // `write` 是页内写操作需要的（没它就看得到、改不了）。权限来自控制面按「你是谁」实时解析的结果，
    // 所以把人升级/降级之后，他那台 dsh 下一轮同步就换界面 —— 不用重新绑定。
    // 服务端另有一道同名的拒绝，权限不靠 UI 兜。
    /**
     * 右上角的「当前登录成员」：名字取自本机入网凭据（auth.employee），
     * 显示名从成员表里对一下（没有就用用户名）。没入网/被吊销时说的是状态，不是名字。
     */
    const SECTIONS = [
      { id: 'home', label: '团队概览', icon: 'home' },
      { id: 'personal', label: '个人用量', icon: 'usage' },
      { id: 'usage', label: '团队用量', icon: 'team', perm: 'view' },
      { id: 'members', label: '成员与设备', icon: 'device' },
      { id: 'collab', label: '团队协作', icon: 'task' },
      { id: 'plugins', label: '团队库', icon: 'library' },
      { id: 'gateway', label: '模型网关', icon: 'gateway' },
      { id: 'settings', label: '其他设置', icon: 'settings' },
    ];
    function FleetIcon({ name = 'team', size = 20 }) {
      const paths = {
        home: 'M3 11 12 3l9 8M5 10v11h5v-7h4v7h5V10',
        usage: 'M4 20V10h4v10M10 20V4h4v16M16 20v-7h4v7',
        team: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M16 3a4 4 0 0 1 0 8M22 21v-2a4 4 0 0 0-3-3.87',
        device: 'M3 4h18v13H3zM8 21h8M12 17v4',
        task: 'M5 3h14v18H5zM8 8h8M8 12h8M8 16h5',
        library: 'M3 4h4v17H3zM10 4h4v17h-4zM17 5l3-1 3 16-3 1z',
        gateway: 'M4 3h16v7H4zM4 14h16v7H4zM7 6h1M7 17h1M12 10v4',
        settings: 'M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2',
        appearance: 'M4 3h16v18H4zM4 8h16M9 8v13M13 12h3M13 16h3',
        collapse: 'M15 6l-6 6 6 6',
        expand: 'M9 6l6 6-6 6',
        arrow: 'M5 12h14M13 6l6 6-6 6',
        menu: 'M4 6h16M4 12h16M4 18h16',
        close: 'M6 6l12 12M6 18 18 6',
        plus: 'M12 5v14M5 12h14',
        check: 'M5 12l4 4L19 6',
        minus: 'M5 12h14',
        lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
        info: 'M12 11v6M12 7h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
        up: 'M6 15l6-6 6 6',
        down: 'M6 9l6 6 6-6',
      };
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: paths[name] || paths.team }),
        name === 'team' ? h('circle', { cx: 9, cy: 7, r: 4 }) : null,
        name === 'settings' ? h('circle', { cx: 12, cy: 12, r: 4 }) : null);
    }
    function FleetPanelIcon(props) { return h(FleetIcon, { name: 'team', size: props?.size || 18 }); }

    function usePluginInbox(enabled, context) {
      const [inbox, setInbox] = React.useState({ loading: true });
      React.useEffect(() => {
        if (!enabled) { setInbox({ loading: false }); return; }
        let alive = true, request = 0;
        setInbox({ loading: true });
        const load = async () => {
          const current = ++request;
          try {
            const res = await fetch('/api/dsh-fleet/plugins', { credentials: 'same-origin' });
            const data = await res.json();
            if (alive && current === request) setInbox({ loading: false, ...data });
          } catch (e) { if (alive && current === request) setInbox({ loading: false, ok: false, error: String(e.message || e) }); }
        };
        void load();
        const timer = window.setInterval(() => void load(), 30_000);
        return () => { alive = false; window.clearInterval(timer); };
      }, [enabled, context]);
      return inbox;
    }
    const countText = (value) => value == null ? '—' : kfmt(value);
    function UsageStats({ usage, currency }) {
      const buckets = usage?.buckets;
      return h(StatRow, null,
        h(Stat, { k: '请求次数', v: countText(usage?.requests), sub: 'Gateway 计量' }),
        h(Stat, { k: '输入 / 输出 tokens', v: `${countText(buckets?.input)} / ${countText(buckets?.output)}`, sub: `缓存 ${countText(buckets?.cacheRead)} tokens` }),
        h(Stat, { k: '成功率', v: '未提供', sub: '当前接口未提供成功与失败次数' }),
        h(Stat, { k: '费用', v: usage?.usedQuota == null || !currency ? '未知' : money(usage.usedQuota, currency), sub: currency ? `Gateway 计量 · ${currency.code}` : '尚未取得计价币种' }));
    }
    function OverviewBranch({ self, team, can, inbox, navigate }) {
      if (self.loading) return h(Card, { title: '读取团队状态' }, h(Empty, null, '正在连接 DSH 插件…'));
      if (!self.enrolled || self.revoked) return h('div', null,
        h('div', { className: 'fl-head' }, h('div', null, h('h1', { className: 'fl-title fl-home-title' }, '接入你的团队。'), h('div', { className: 'fl-sub' }, '用 NovaFlow 账号接入，随后添加一位成员。模型配置可以稍后完成。'))),
        h(JoinCard, { revoked: self.revoked, current: self.auth?.employee, defaultControlPlane: self.defaultControlPlane, onJoined: navigate.onJoined }));
      const tasks = [];
      if (self.lastError) tasks.push({ title: '处理连接与同步异常', description: self.lastError, action: '查看连接', route: 'settings', icon: 'settings' });
      if (can('view') && team.ok === false) tasks.push({ title: '团队数据读取失败', description: team.error || '检查 Control Plane 连接后重试。', action: '查看连接', route: 'settings', icon: 'gateway' });
      for (const key of team.join?.keys || []) if (key.pending_action) tasks.push({ title: `${key.employee_username || '成员'} 的 Gateway 吊销未完成`, description: '旧凭据正在自动重试吊销，完成前不能恢复或换发。', action: '查看成员', route: 'members', icon: 'device' });
      if (team.ok && can('members:write') && (team.employees || []).length <= 1) tasks.push({ title: '添加第一位团队成员', description: '只需用户名，显示名、模型策略与额度可以稍后配置。', action: '添加成员', route: 'members', addMember: true, icon: 'team' });
      const pending = can('plugins:approve') ? (inbox.plugins || []).filter((p) => p.status === 'pending') : [];
      if (pending.length) tasks.push({ title: `审批 ${pending.length} 份团队插件`, description: '查看插件名称、版本和用途后审批。', action: '查看内容', route: 'plugins', icon: 'library' });
      const teamUsage = team.totals?.usage;
      const usage = can('view') ? team.ok && !team.gatewayUnavailable && teamUsage?.month ? { ...teamUsage.month, buckets: teamUsage.month.buckets || teamUsage.buckets } : null : self.usage?.month;
      const currency = can('view') && team.ok ? team.currency : self.currency;
      return h('div', null,
        h('div', { className: 'fl-head' }, h('div', null,
          h('h1', { className: 'fl-title fl-home-title' }, '把协作，', h('br'), '推进一步。'),
          h('div', { className: 'fl-sub' }, '先处理需要你关注的事。')),
          can('members:write') ? h(Btn, { variant: 'primary', onClick: () => navigate('members', true) }, '添加成员') : null),
        h('div', { className: 'fl-focus-grid' },
          h(Card, { title: can('view') ? '需要处理' : '我的待办', sub: '来自当前团队的实际状态', right: h('span', { className: 'fl-pill fl-neutral' }, `${tasks.length} 项`) },
            tasks.length ? tasks.map((task, index) => h('div', { className: 'fl-queue-row', key: index },
              h('span', { className: 'fl-task-icon' }, h(FleetIcon, { name: task.icon })),
              h('div', null, h('strong', null, task.title), h('p', null, task.description)),
              h(Btn, { sm: true, onClick: () => navigate(task.route, task.addMember) }, task.action)))
              : h(Empty, null, team.loading || inbox.loading ? '正在读取待处理事项…' : '当前没有需要处理的事项。')),
          h('section', { className: 'fl-studio' }, h('h2', null, '工具到位。', h('br'), '团队同行。'), h(Btn, { onClick: () => navigate('plugins') }, '打开团队库', h(FleetIcon, { name: 'arrow', size: 16 })))),
        h('h2', { className: 'fl-section-heading' }, can('view') ? '团队用量' : '个人用量'),
        h('p', { className: 'fl-sub', style: { marginBottom: 18 } }, '本月 · Gateway 计量'),
        h(UsageStats, { usage, currency }),
        h('div', { className: 'fl-actions' }, h(Btn, { onClick: () => navigate(can('view') ? 'usage' : 'personal') }, '查看用量明细')));
    }
    function UsageBranch({ self, team, personal }) {
      const [period, setPeriod] = React.useState('month');
      const [selected, setSelected] = React.useState('all');
      if (self.loading || (!personal && team.loading)) return h(Card, null, h(Empty, null, '读取用量中…'));
      if (!self.enrolled || self.revoked) return h(Card, { title: '尚未接入团队' }, h(Empty, null, '请先在团队概览用 NovaFlow 账号接入。'));
      if (!personal && (team.ok === false || team.gatewayUnavailable)) return h(Card, { title: '用量暂不可用' }, h(Note, { msg: { bad: true, text: team.error || 'Gateway 计量尚未加载，请稍后重试。' } }));
      const rows = personal ? [{ username: self.auth?.employee, usage: self.usage }] : team.quota || [];
      const filtered = selected === 'all' || personal ? rows : rows.filter((r) => r.username === selected);
      const available = filtered.filter((r) => r.usage?.[period]);
      const sum = available.length && available.length === filtered.length ? available.reduce((s, r) => {
        const u = r.usage[period];
        s.requests += u.requests || 0; s.usedQuota += u.usedQuota || 0;
        if (u.buckets && s.buckets) for (const k of ['input', 'output', 'cacheRead']) s.buckets[k] += u.buckets[k] || 0;
        else s.buckets = null;
        return s;
      }, { requests: 0, usedQuota: 0, buckets: { input: 0, output: 0, cacheRead: 0 } }) : null;
      const currency = personal ? self.currency : team.currency;
      return h('div', null,
        h('div', { className: 'fl-toolbar' },
          !personal ? h('label', { className: 'fl-inline' }, '成员', h('select', { className: 'fl-sel', value: selected, onChange: (e) => setSelected(e.target.value) },
            h('option', { value: 'all' }, '全部成员'), rows.map((r) => h('option', { key: r.username, value: r.username }, r.username)))) : null,
          h('label', { className: 'fl-inline' }, '时间', h('select', { className: 'fl-sel', value: period, onChange: (e) => setPeriod(e.target.value) }, h('option', { value: 'month' }, '本月'), h('option', { value: 'day' }, '今天'))),
          h('label', { className: 'fl-inline', title: '成员自配模型的采集与去重尚未接入' }, h('input', { type: 'checkbox', checked: false, disabled: true, readOnly: true }), '显示非团队模型')),
        h(UsageStats, { usage: sum, currency }),
        h(Card, { title: personal ? '我的用量' : '成员用量', sub: 'Gateway 计量 · 按 Member 汇总' },
          h('div', { className: 'fl-table-wrap' }, h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null, ['成员', '请求次数', '输入 tokens', '输出 tokens', '缓存 tokens', '费用'].map((v) => h('th', { key: v }, v)))),
            h('tbody', null, filtered.length ? filtered.map((r) => { const u = r.usage?.[period]; return h('tr', { key: r.username },
              h('td', null, r.username), h('td', null, countText(u?.requests)), h('td', null, countText(u?.buckets?.input)), h('td', null, countText(u?.buckets?.output)), h('td', null, countText(u?.buckets?.cacheRead)), h('td', null, u?.usedQuota == null || !currency ? '未知' : money(u.usedQuota, currency))); }) : h('tr', null, h('td', { colSpan: 6 }, '暂无可用的用量数据。'))))),
          h('p', { className: 'fl-sub' }, '当前只统计团队 Gateway。自配模型上报、成功率和按成员筛选模型明细尚未接入；缺失数据用「—」或「未知」表示。')),
        !personal && selected === 'all' ? h(Card, { title: '模型汇总', sub: `最近 ${team.byModelWindowDays || 30} 天 · 独立统计窗口，不随上方时间筛选变化` },
          h('div', { className: 'fl-table-wrap' }, h('table', { className: 'fl-table' },
            h('thead', null, h('tr', null, ['模型', '请求次数', '输入 tokens', '输出 tokens', '缓存 tokens', '费用'].map((v) => h('th', { key: v }, v)))),
            h('tbody', null, (team.byModel || []).length ? team.byModel.map((r) => h('tr', { key: r.model }, h('td', null, r.model), h('td', null, countText(r.requests)), h('td', null, countText(r.input)), h('td', null, countText(r.output)), h('td', null, countText(r.cacheRead)), h('td', null, r.quota == null || !currency ? '未知' : money(r.quota, currency)))) : h('tr', null, h('td', { colSpan: 6 }, '当前窗口没有模型计量记录。')))))) : null);
    }
    function DeviceBranch({ self }) {
      return h(Card, { title: '当前设备', sub: '来自本机 DSH 插件状态' },
        h(Row, { k: '所属成员', v: self.auth?.employee || '未接入' }), h(Row, { k: '设备 ID', v: self.deviceId == null ? '未取得' : `#${self.deviceId}` }),
        h(Row, { k: '连接状态', v: self.revoked ? '凭据已吊销' : !self.enrolled ? '未接入' : self.lastError ? '同步异常' : self.lastSyncAt ? '已回连' : '等待同步' }),
        h(Row, { k: '最近回连', v: self.lastSyncAt ? new Date(self.lastSyncAt).toLocaleString() : '尚未回连' }),
        h(Row, { k: '插件版本', v: self.pluginVersion || '未提供' }),
        h(Row, { k: 'DSH 版本', v: '当前宿主接口未提供' }),
        h('p', { className: 'fl-sub' }, '全团队设备列表、其他设备在线状态和远程安装任务尚未接入。'));
    }
    function CollaborationBranch() {
      return h('div', { className: 'fl-grid-2' },
        h(Card, { title: '团队公告与待办' }, h(Empty, null, '公告发布、成员确认和任务反馈尚未接入服务端。')),
        h(Card, { title: '插件安装协作' }, h(Empty, null, '逐设备同意、下次启动安装与安装回执尚未接入。团队库可以上传、审批和下载插件。')));
    }
    function SettingsBranch({ self, loadSelf, reloadTeam }) {
      return h('div', null,
        h(Card, { title: '团队信息与通知' }, h('p', { className: 'fl-sub' }, '团队名称编辑和通知偏好的服务端接口尚未接入。当前身份与权限由 Control Plane 管理。')),
        h(Card, { title: '连接与版本', right: h(Btn, { sm: true, onClick: () => { void loadSelf(); void reloadTeam(); } }, '刷新状态') },
          h(Row, { k: 'Control Plane', v: self.controlPlane || '未接入' }), h(Row, { k: '连接／同步状态', v: self.lastError || (self.enrolled ? '已接入' : '未接入') }),
          h(Row, { k: '最近同步', v: self.lastSyncAt ? new Date(self.lastSyncAt).toLocaleString() : '尚未同步' }), h(Row, { k: '权限组', v: self.selfRole?.name || '未取得' }),
          h(Row, { k: '插件版本' }, h(PluginUpdateControl, { version: self.pluginVersion, onUpdated: loadSelf })), h(Row, { k: '配置版本', v: self.configVersion || '未取得' }),
          h('details', { style: { marginTop: 18 } }, h('summary', null, '团队接入与网关诊断'), h('div', { style: { marginTop: 18 } }, h(FleetCard, { state: self, reload: loadSelf })))));
    }
    function issuedNotice(view, active, membersTab, state) {
      return view.issued && view.self.permissions?.includes('keys:write')
        && !(active === 'members' && membersTab === 'members')
        ? h(Issued, { data: view.issued, onClose: state.dismissIssued }) : null;
    }

    function FleetPage() {
      const rootRef = React.useRef(null), workspaceRef = React.useRef(null);
      const hostTheme = useFleetTheme(rootRef);
      const [section, setSection] = React.useState('home');
      const [gatewayTab, setGatewayTab] = React.useState('connection');
      const [membersTab, setMembersTab] = React.useState('members');
      const [jumpMember, setJumpMember] = React.useState(false);
      const [view, state] = useMemberTeam();
      const { self, team } = view;
      const loadSelf = state.refreshSelf, reloadTeam = state.refreshTeam;
      const perms = self.revoked || !self.enrolled ? [] : self.permissions || [];
      const can = (p) => !p || perms.includes(p);
      const visible = SECTIONS.filter((s) => can(s.perm));
      const active = visible.some((s) => s.id === section) ? section : 'home';
      const current = SECTIONS.find((s) => s.id === active);
      const inbox = usePluginInbox(Boolean(self.enrolled && !self.revoked), view.context);
      const navigate = (id, addMember = false) => { setSection(id); if (id === 'members') setMembersTab('members'); setJumpMember(Boolean(addMember)); workspaceRef.current?.scrollTo({ top: 0 }); };
      navigate.onJoined = async () => { const ok = await loadSelf(); if (ok) void reloadTeam(); };
      React.useEffect(() => {
        if (active !== 'members' || !jumpMember || team.loading) return;
        const frame = requestAnimationFrame(() => { const target = rootRef.current?.querySelector('#fl-create-member'); if (target) target.scrollIntoView({ block: 'start' }); setJumpMember(false); });
        return () => cancelAnimationFrame(frame);
      }, [active, jumpMember, team.loading]);
      const branchProps = { team, reload: reloadTeam, can, perms, self, state };
      const subtitles = { personal: '当前 Member 的模型用量，汇总到人。', usage: '团队与成员用量，来源和缺失数据分别标明。', members: '管理成员、入网密钥、配额与权限组。', collab: '公告、待办与逐设备安装协作。', plugins: '分享、审批和下载版本明确的团队插件。', settings: '团队信息、通知与连接状态。' };
      const connection = self.revoked ? '凭据已吊销' : self.enrolled ? self.lastError ? '同步异常' : '已接入 Control Plane' : '等待接入团队';
      return h('div', { className: 'fl-root', 'data-theme': hostTheme, ref: rootRef },
        h('style', null, CSS),
        h('div', { className: 'fl-layout' },
          h('header', { className: 'fl-topbar' },
            h('div', { className: 'fl-crumb' }, h('span', null, '团队设置'), '/', h('strong', null, current.label)),
            h('div', { className: 'fl-connection' }, h('span', { className: `fl-dot ${self.revoked ? 'fl-bad' : self.enrolled ? (self.lastError ? 'fl-warn' : 'fl-ok') : 'fl-neutral'}` }), h('span', null, connection), self.auth?.employee ? h('span', { className: 'fl-top-user' }, self.auth.employee) : null)),
          h('nav', { className: 'fl-topnav', 'aria-label': '团队设置导航' }, visible.map((s) => h('button', { key: s.id, type: 'button', 'aria-current': active === s.id ? 'page' : undefined, onClick: () => navigate(s.id) }, h(FleetIcon, { name: s.icon, size: 16 }), h('span', null, s.label)))),
          h('main', { className: 'fl-workspace', ref: workspaceRef },
            h('div', { className: 'fl-inner', key: view.context },
              active !== 'home' ? h('div', { className: 'fl-head' }, h('div', null, h('h1', { className: 'fl-title' }, current.label), h('div', { className: 'fl-sub' }, subtitles[active]))) : null,
              team.gatewayUnavailable && can('view') ? h(Note, { msg: { bad: true, text: 'Gateway 数据暂不可用；成员、权限组和密钥状态仍可查看。' } }) : null,
              self.ok === false ? h(Note, { msg: { bad: true, text: self.lastError } }) : null,
              team.stale ? h(Note, { msg: { bad: true, text: `团队数据未刷新：${team.error}。${team.ok ? '当前显示上次成功快照。' : '暂未取得团队快照。'}` } }) : null,
              active === 'home' ? h(OverviewBranch, { self, team, can, inbox, navigate }) : null,
              active === 'personal' ? h(UsageBranch, { self, team, personal: true }) : null,
              active === 'usage' ? h(UsageBranch, { self, team, personal: false }) : null,
              active === 'members' ? h('div', { className: 'fl-seg', role: 'tablist', 'aria-label': '成员与设备' },
                [{ id: 'members', label: '成员与配额', perm: 'view' }, { id: 'devices', label: '我的设备' }, { id: 'roles', label: '权限组', perm: 'keys:write' }].filter((s) => can(s.perm)).map((s) => h('button', { className: 'fl-seg-btn', role: 'tab', key: s.id, 'aria-selected': membersTab === s.id || (!can('view') && s.id === 'devices'), onClick: () => setMembersTab(s.id) }, s.label))) : null,
              issuedNotice(view, active, membersTab, state),
              active === 'members' && membersTab === 'members' && can('view') ? h(MembersBranch, { ...branchProps, key: view.context }) : null,
              active === 'members' && (membersTab === 'devices' || !can('view')) ? h(DeviceBranch, { self }) : null,
              active === 'members' && membersTab === 'roles' && can('keys:write') ? h(PermissionsBranch, branchProps) : null,
              active === 'collab' ? h(CollaborationBranch) : null,
              active === 'plugins' ? self.enrolled && !self.revoked ? h('div', null, h(PluginsBranch, { can, perms }), h('p', { className: 'fl-sub' }, 'Skills、常用指令、模板和远程安装任务尚未接入。')) : h(Card, null, h(Empty, null, '接入团队后可以查看团队插件库。')) : null,
              active === 'gateway' ? h('div', null,
                h('div', { className: 'fl-seg', role: 'tablist', 'aria-label': '模型网关' },
                  [{ id: 'connection', label: '连接与诊断' }, { id: 'channels', label: '渠道', perm: 'view' }, { id: 'pricing', label: '价格表', perm: 'view' }].filter((s) => can(s.perm)).map((s) => h('button', { className: 'fl-seg-btn', role: 'tab', key: s.id, 'aria-selected': gatewayTab === s.id, onClick: () => setGatewayTab(s.id) }, s.label))),
                gatewayTab === 'connection' || !can('view') ? h('div', null, h(FleetCard, { state: self, reload: loadSelf }), can('view') ? h('details', { style: { margin: '20px 0' } }, h('summary', null, 'Gateway 计量、趋势与对账'), h('div', { style: { marginTop: 20 } }, h(GatewayMeteringBranch))) : null) : null,
                gatewayTab === 'channels' && can('view') ? h(ChannelsBranch, branchProps) : null,
                gatewayTab === 'pricing' && can('view') ? h(PricingBranch, branchProps) : null) : null,
              active === 'settings' ? h(SettingsBranch, { self, loadSelf, reloadTeam }) : null,
              h('footer', { className: 'fl-footnote' }, h('strong', null, 'fleet.'), h('span', null, 'DSH 团队工作空间'))))));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 团队设置现在是「设置」面板里的一个分区；页面内部用顶部导航，不再有第二层左侧栏。
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: PANEL_ID, order: 20, label: () => '团队设置' },
          FleetPage,
        ));
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
          { name: 'settings.section.icon', id: PANEL_ID },
          FleetPanelIcon,
        ));
      },
    };
  },
});
