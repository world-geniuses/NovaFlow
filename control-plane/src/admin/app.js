'use strict';
const $ = (selector) => document.querySelector(selector);
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const icons = {
  overview: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  channels: '<circle cx="5" cy="12" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="19" cy="19" r="2"/><path d="M7 12h5l5-7M12 12l5 7"/>',
  pricing: '<path d="M20 13l-7 7a2 2 0 0 1-3 0l-7-7V4h9l8 8a1 1 0 0 1 0 1Z"/><circle cx="7.5" cy="8" r="1"/>',
  members: '<circle cx="9" cy="8" r="3"/><path d="M3 21v-3a6 6 0 0 1 12 0v3M17 5a3 3 0 0 1 0 6M18 15a5 5 0 0 1 3 6"/>',
  usage: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  roles: '<path d="M12 3l8 4v5c0 5-8 9-8 9S4 17 4 12V7l8-4Z"/><path d="m8 12 3 3 5-6"/>',
  policies: '<path d="M4 6h16M4 12h16M4 18h16M8 3v6M16 9v6M10 15v6"/>',
  plugins: '<path d="M4 4h6v3a2 2 0 0 0 4 0V4h6v6h-3a2 2 0 0 0 0 4h3v6h-6v-3a2 2 0 0 0-4 0v3H4V4Z"/>',
  updates: '<path d="M20 7v5h-5M4 17v-5h5M5 8a8 8 0 0 1 13-3l2 3M4 16l2 3a8 8 0 0 0 13-3"/>',
  diagnostics: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  audit: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 7h6M9 12h6M9 17h3"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  theme: '<path d="M20 13A8.5 8.5 0 0 1 11 4a8.5 8.5 0 1 0 9 9Z"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5M5 8a8 8 0 0 1 13-3l2 3M4 16l2 3a8 8 0 0 0 13-3"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
};
const icon = (name) => `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.overview}</svg>`;
const pages = {
  overview: ['概览', '查看网关运行状态、团队额度与最近用量。'],
  channels: ['渠道', '连接上游服务，管理可用模型与路由优先级。'],
  pricing: ['模型价格', '配置计价规则；金额和用量沿用 Gateway 的计量口径。'],
  members: ['成员与额度', '管理团队成员、模型策略与已发放额度。'],
  usage: ['用量', '查看 Gateway 记录的调用、tokens 与实际费用。'],
  roles: ['权限组', '管理团队权限与分组成员；权限始终属于成员。'],
  policies: ['模型策略', '配置团队模型范围，将策略同步到网关。'],
  plugins: ['团队插件库', '上传、审批与下载团队插件包。'],
  diagnostics: ['诊断与对账', '查看上游余额、设备回连与用量对账结果。'],
  updates: ['网关更新', '自动检测 GitHub 网关发布，手动触发备份与更新。'],
  audit: ['审计', '按成员身份记录的管理操作，便于核对和追溯。'],
};
let session = null, page = 'overview', data = {}, loadId = 0, controller = null, busy = false, editorAction = null, editorRevision = 0, editorReadId = 0, catalog = null, updateTimer = null;
const pagePermission = { roles: 'keys:write', audit: 'audit:read' };
const can = (permission) => session?.permissions.includes(permission);
const money = (value, currency) => {
  if (value == null) return '—';
  if (!currency) return `${Number(value).toLocaleString('zh-CN')} quota`;
  const amount = Number(value) / (currency.quotaPerUnit || 500000) * (currency.rate ?? 1);
  return `${currency.symbol}${amount.toFixed(Math.abs(amount) >= 1000 ? 2 : Math.abs(amount) >= 1 ? 3 : 4)}`;
};
const number = (value) => value == null ? '—' : Number(value).toLocaleString('zh-CN');
const date = (value) => value == null ? '—' : new Date(typeof value === 'number' ? value * 1000 : value).toLocaleString('zh-CN', { hour12: false });
const pill = (label, tone = 'neutral') => `<span class="pill ${tone}">${escapeHTML(label)}</span>`;
const button = (label, action, id = '', permission = '') => permission && !can(permission) ? '' : `<button class="button small" type="button" data-action="${action}" data-id="${escapeHTML(id)}" ${permission ? 'data-write' : ''}>${escapeHTML(label)}</button>`;
const empty = (title, detail, action = '') => `<div class="empty"><h3>${escapeHTML(title)}</h3><p>${escapeHTML(detail)}</p>${action}</div>`;
const panel = (title, sub, content, right = '') => `<section class="panel"><div class="panel-heading"><div><h2>${escapeHTML(title)}</h2><p>${escapeHTML(sub)}</p></div>${right}</div>${content}</section>`;
const table = (headers, rows) => `<div class="table-scroll"><table><thead><tr>${headers.map((h) => `<th>${escapeHTML(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
const metric = (label, value, sub = '') => `<div class="metric"><dt>${escapeHTML(label)}</dt><dd>${escapeHTML(value)}</dd><small>${escapeHTML(sub)}</small></div>`;
const detail = (label, value) => `<div><dt>${escapeHTML(label)}</dt><dd>${escapeHTML(value)}</dd></div>`;
const field = (name, label, control, help = '') => `<div class="form-field"><label for="field-${name}">${escapeHTML(label)}</label>${control}${help ? `<p class="field-help">${escapeHTML(help)}</p>` : ''}</div>`;
const input = (name, value = '', type = 'text', attributes = '') => `<input id="field-${name}" name="${name}" type="${type}" value="${escapeHTML(value)}" ${attributes}>`;
const select = (name, rows, selected) => `<select id="field-${name}" name="${name}">${rows.map((row) => `<option value="${escapeHTML(row.id)}" ${String(selected) === String(row.id) ? 'selected' : ''}>${escapeHTML(row.name)}</option>`).join('')}</select>`;
const models = (value) => (Array.isArray(value) ? value : String(value || '').split(',')).map((v) => v.trim()).filter(Boolean);
function notify(text, bad = false) { $('#notice').textContent = text; $('#notice').classList.toggle('bad', bad); $('#notice').hidden = false; }
function theme() {
  let selected = 'cloud';
  try { selected = localStorage.getItem('fleet-console-theme') === 'dark' ? 'dark' : 'cloud'; } catch {}
  document.documentElement.dataset.theme = selected;
  $('#login-theme').textContent = selected === 'dark' ? '切换为云白主题' : '切换为石墨主题';
  $('#theme').setAttribute('aria-label', selected === 'dark' ? '切换为云白主题' : '切换为石墨主题');
}
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'cloud' : 'dark';
  try { localStorage.setItem('fleet-console-theme', next); } catch {}
  document.documentElement.dataset.theme = next;
  $('#login-theme').textContent = next === 'dark' ? '切换为云白主题' : '切换为石墨主题';
  $('#theme').setAttribute('aria-label', next === 'dark' ? '切换为云白主题' : '切换为石墨主题');
}
function closeMenu() { $('#app').classList.remove('nav-open'); $('#backdrop').hidden = true; $('#menu').setAttribute('aria-expanded', 'false'); }
function loginScreen() {
  clearTimeout(updateTimer);
  loadId++; controller?.abort(); session = null; data = {}; closeEditor(); closeMenu();
  $('#view').replaceChildren(); $('#username').textContent = ''; $('#role').textContent = '';
  $('#app').hidden = true; $('#login').hidden = false; $('#login-password').value = ''; $('#login-message').hidden = true;
}
function showApp(value) {
  session = value; $('#login').hidden = true; $('#app').hidden = false;
  $('#username').textContent = value.username; $('#role').textContent = value.role || '团队成员';
  $('#avatar').textContent = value.username.slice(0, 1).toUpperCase();
  $('#navigation').innerHTML = Object.entries(pages).filter(([id]) => !pagePermission[id] || can(pagePermission[id])).map(([id, [label]]) => `<a href="#${id}" ${page === id ? 'aria-current="page"' : ''}>${icon(id)}${escapeHTML(label)}</a>`).join('');
}
async function request(path, options = {}) {
  const headers = { ...options.headers };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (session && options.method && options.method !== 'GET') headers['x-fleet-csrf'] = session.csrf;
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  let body;
  try { body = await response.json(); } catch { throw new Error('服务返回了无效响应，请稍后刷新'); }
  if (!response.ok || body.ok === false) {
    if (response.status === 401 && path !== '/admin/session') loginScreen();
    const error = new Error(body.error || `请求失败（${response.status}）`); error.status = response.status; throw error;
  }
  return body;
}
const api = (suffix, options) => request(`/api/admin/${suffix}`, options);
const search = (placeholder) => `<input id="search" type="search" placeholder="${escapeHTML(placeholder)}" aria-label="${escapeHTML(placeholder)}">`;
function channelTable(rows, compact = false) {
  if (!rows.length) return empty('还没有上游渠道', '添加一个渠道，并为模型设置价格后，成员即可使用团队模型。', compact ? '<a class="button" href="#channels">配置渠道</a>' : '');
  return table(compact ? ['渠道', '状态', '模型'] : ['渠道', '状态', '模型', '路由', '操作'], rows.map((channel) => `<tr data-search="${escapeHTML(`${channel.name} ${channel.type} ${channel.models}`.toLowerCase())}"><td><strong>${escapeHTML(channel.name)}</strong><small>${escapeHTML(channel.type)}${compact ? '' : `<br>${escapeHTML(channel.baseURL || channel.base_url || '')}`}</small></td><td>${pill(channel.status === 1 ? '启用' : '停用', channel.status === 1 ? 'ok' : 'neutral')}</td><td class="models">${escapeHTML(models(channel.models).join('、') || '未指定模型')}</td>${compact ? '' : `<td><span class="numeric">优先级 ${escapeHTML(channel.priority)} · 权重 ${escapeHTML(channel.weight)}</span></td><td><div class="table-actions">${button('编辑', 'edit-channel', channel.id, 'channels:write')}${button(channel.status === 1 ? '停用' : '启用', 'toggle-channel', channel.id, 'channels:write')}${button('删除', 'delete-channel', channel.id, 'channels:write')}</div></td>`}</tr>`));
}
function trend(days, measure = 'quota') {
  if (!days.some((day) => day.requests > 0)) return empty('最近没有调用', '有真实模型调用后，这里会显示每日费用趋势。');
  return `<div class="chart" role="img" aria-label="最近 ${days.length} 天的每日调用${measure === 'quota' ? '费用' : measure === 'requests' ? '次数' : 'tokens'}">${days.map((day) => `<div class="chart-column"><i data-height="${measure === 'tokens' ? (day.input ?? 0) + (day.output ?? 0) + (day.cacheRead ?? 0) : day[measure]}" title="${escapeHTML(`${day.day}：${money(day.quota, data.quota?.currency || data.daily?.currency)} · ${number(day.requests)} 次调用`)}"></i></div>`).join('')}</div><div class="chart-labels"><span>${escapeHTML(days[0]?.day)}</span><span>${escapeHTML(days.at(-1)?.day)}</span></div><p class="chart-note">每日数据来自 Gateway 计量，未发生调用的日期按零显示。</p>`;
}
function trendPanel() { return panel('每日趋势', '全团队 · 最近 14 天 · Gateway 计量', '<div id="daily-chart">' + trend(data.daily.days) + '</div>', '<label class="inline-label" for="trend-metric">指标<select id="trend-metric"><option value="quota">费用</option><option value="requests">调用次数</option><option value="tokens">tokens</option></select></label>'); }
function renderOverview() {
  const q = data.quota, cur = q.currency, totals = q.totals, channels = data.channels.channels;
  const enabled = channels.filter((c) => c.status === 1).length;
  return `<dl class="metrics">${metric('本月调用', number(totals.usage.month.requests), 'Gateway 计量')}${metric('本月费用', money(totals.usage.month.usedQuota, cur), cur?.code || '原始 quota')}${metric('团队成员', number(q.employees.length), '多台设备按成员归集')}${metric('启用渠道', number(enabled), `共 ${channels.length} 个渠道`)}</dl><div class="split">${trendPanel()}${panel('团队额度', '按成员汇总 · 剩余额度为调用准入依据', `<dl class="detail-list quota-total">${detail('剩余额度', money(totals.quota.remainingQuota, cur))}</dl><dl class="detail-list">${detail('累计已批', money(totals.quota.grantedQuota, cur))}${detail('累计已用', money(totals.quota.usedQuota, cur))}${detail('本月输入 tokens', number(totals.usage.buckets.input))}${detail('本月输出 tokens', number(totals.usage.buckets.output))}</dl>`)}</div>${panel('网关状态', '当前服务检查结果', `<dl class="detail-list">${detail('Control Plane', data.health.checks?.database === 'ok' ? '正常' : '异常')}${detail('Gateway', data.health.checks?.gateway === 'ok' ? '正常' : '异常')}${detail('数据更新', date(q.asOf))}</dl>`)}${panel('上游渠道', '团队模型的连接来源', channelTable(channels, true), '<a class="button small" href="#channels">管理渠道</a>')}${modelSummary()}${memberRanking()}${upstreamPanel()}${reconciliationPanel()}`;
}
function renderChannels() {
  const rows = data.channels.channels, enabled = rows.filter((row) => row.status === 1).length;
  return `<dl class="metrics">${metric('全部渠道', number(rows.length))}${metric('启用中', number(enabled))}${metric('已停用', number(rows.length - enabled))}${metric('覆盖模型', number(new Set(rows.flatMap((row) => models(row.models))).size))}</dl>${panel('渠道列表', '优先级高者优先，同档按权重选择。密钥不会在页面回显。', channelTable(rows), search('搜索渠道或模型'))}${upstreamPanel()}`;
}
function renderPricing() {
  const rows = data.pricing.models;
  return panel('模型价格表', '单价为每百万 tokens 的 USD 价格；分时规则会列出不同档位。', rows.length ? table(['模型', '状态', '输入 / 缓存命中 / 输出', '操作'], rows.map((row) => `<tr data-search="${escapeHTML(row.model_name.toLowerCase())}"><td class="model-name"><strong>${escapeHTML(row.model_name)}</strong><small>${escapeHTML(row.expr || '尚未配置计价规则')}</small></td><td>${pill(row.priced ? '已配价' : '未配价', row.priced ? 'ok' : 'warn')}</td><td class="numeric">${row.rates?.map((rate) => `<div>${[rate.input, rate.cacheRead, rate.output].map((v) => v == null ? '—' : `$${Number(v).toFixed(3)}`).join(' / ')}<small>${escapeHTML(rate.tier || '')}</small></div>`).join('') || '—'}</td><td class="num">${button('24 小时曲线', 'price-curve', row.model_name)}${button('设置价格', 'edit-price', row.model_name, 'pricing:write')}</td></tr>`)) : empty('还没有模型', '先在渠道中填写支持的模型，再为它们配置计价规则。'), search('搜索模型'));
}
function renderMembers() {
  const rows = data.members.employees, cur = data.quota.currency;
  return (data.quota.unavailable ? `<p class="notice bad">网关用量暂不可用：${escapeHTML(data.quota.error)}。成员与密钥管理仍可操作。</p>` : '') + panel('成员额度', '发放额度使用 USD 单位；表格按网关当前币种显示。', rows.length ? table(['成员', '权限组 / 策略', '已批', '已用', '剩余', '操作'], rows.map((row) => {
    const snap = data.quota.employees?.find((item) => item.username === row.username)?.quota;
    const ratio = snap?.grantedQuota > 0 ? Math.max(0, Math.min(100, snap.usedQuota / snap.grantedQuota * 100)) : 0;
    return `<tr data-search="${escapeHTML(`${row.name} ${row.username}`.toLowerCase())}"><td><strong>${escapeHTML(row.name || row.username)}</strong><small>${escapeHTML(row.username)} · ${number(row.deviceCount)} 台设备</small><small>${keyStatus(data.join?.keys.find((k) => k.employee_id === row.id), row)}</small></td><td>${escapeHTML(data.roles.roles.find((role) => role.id === row.role_id)?.name || '—')}<small>${escapeHTML(row.policy_name || '—')}</small></td><td class="num">${escapeHTML(snap ? money(snap.grantedQuota, cur) : '—')}</td><td class="num">${escapeHTML(snap ? money(snap.usedQuota, cur) : '—')}</td><td class="num">${escapeHTML(snap ? money(snap.remainingQuota, cur) : '—')}<div class="progress ${snap?.exhausted ? 'bad' : ''}" aria-hidden="true"><i data-width="${ratio}"></i></div></td><td><div class="table-actions">${button('加额度', 'grant-quota', row.id, 'members:write')}${button('详情', 'member-detail', row.id)}${row.id === session.employeeId ? '' : button('权限组', 'set-role', row.id, 'keys:write')}${button('模型策略', 'set-policy', row.id, 'members:write')}${button('入网密钥', 'join-key', row.id, 'keys:write')}${button('登录密码', 'reset-password', row.id, 'keys:write')}</div></td></tr>`;
  })) : empty('还没有团队成员', '创建成员后，可以发放额度并签发入网密钥。'), search('搜索成员'));
}
function renderUsage() {
  const cur = data.quota.currency, rows = data.usage.rows;
  const selected = data.quota.employees.filter((row) => !data.filter || row.username === data.filter);
  return panel('团队用量', 'Gateway 计量 · 多台设备按成员归集', `<div class="toolbar"><label for="usage-member">成员<select id="usage-member"><option value="">全部成员</option>${data.quota.employees.map((row) => `<option value="${escapeHTML(row.username)}" ${data.filter === row.username ? 'selected' : ''}>${escapeHTML(row.username)}</option>`).join('')}</select></label><label for="usage-period">时间<select id="usage-period"><option value="month">本月</option><option value="day">今天</option></select></label></div><div id="usage-summary">${usageSummary(selected, 'month', cur)}</div>`) + trendPanel() + (!data.filter ? modelSummary() : '') + panel('最近调用', '最近 100 条 · 随成员筛选', rows.length ? table(['时间', '成员 / 模型', '输入', '输出', '费用', '耗时'], rows.map((row) => `<tr><td>${escapeHTML(date(row.ts))}</td><td class="model-name"><strong>${escapeHTML(row.user)}</strong><small>${escapeHTML(row.model)}</small></td><td class="num">${number(row.promptTokens)}</td><td class="num">${number(row.completionTokens)}</td><td class="num">${escapeHTML(money(row.quota, cur))}</td><td class="num">${escapeHTML(row.useTime == null ? '—' : `${row.useTime} ms`)}</td></tr>`)) : empty('没有符合条件的调用', '模型调用发生后，记录会自动出现在这里。'));
}
function usageSummary(rows, period, cur) {
  const sum = rows.reduce((total, row) => { const usage = row.usage[period]; total.requests += usage.requests; total.usedQuota += usage.usedQuota; for (const k of ['input', 'output', 'cacheRead']) total.buckets[k] += usage.buckets[k]; return total; }, { requests: 0, usedQuota: 0, buckets: { input: 0, output: 0, cacheRead: 0 } });
  return `<dl class="metrics">${metric('费用', money(sum.usedQuota, cur))}${metric('调用', number(sum.requests))}${metric('输入 / 输出 tokens', `${number(sum.buckets.input)} / ${number(sum.buckets.output)}`)}${metric('缓存 tokens', number(sum.buckets.cacheRead))}</dl>` + table(['成员', '调用', '输入', '输出', '缓存', '费用'], rows.map((row) => { const u = row.usage[period]; return `<tr><td>${escapeHTML(row.username)}</td><td class="num">${number(u.requests)}</td><td class="num">${number(u.buckets.input)}</td><td class="num">${number(u.buckets.output)}</td><td class="num">${number(u.buckets.cacheRead)}</td><td class="num">${escapeHTML(money(u.usedQuota, cur))}</td></tr>`; }));
}
function modelSummary() {
  const rows = data.byModel.models;
  return panel('模型汇总', `最近 ${data.byModel.windowDays} 天 · 独立统计窗口`, rows.length ? table(['模型', '调用', '输入', '输出', '缓存', '费用'], rows.map((r) => `<tr><td class="model-name">${escapeHTML(r.model)}</td><td class="num">${number(r.requests)}</td><td class="num">${number(r.input)}</td><td class="num">${number(r.output)}</td><td class="num">${number(r.cacheRead)}</td><td class="num">${escapeHTML(money(r.quota, data.quota.currency))}</td></tr>`)) : empty('当前窗口没有模型计量', '团队模型调用后会自动记录。'));
}
function memberRanking() {
  const rows = [...data.quota.employees].sort((a, b) => b.usage.month.usedQuota - a.usage.month.usedQuota);
  const max = Math.max(...rows.map((r) => r.usage.month.usedQuota), 1);
  return panel('成员费用排行', '本月 · Gateway 计量', `<div class="rank-list">${rows.map((r) => `<div class="rank"><strong>${escapeHTML(r.username)}</strong><span>${escapeHTML(money(r.usage.month.usedQuota, data.quota.currency))} · ${number(r.usage.month.requests)} 次</span><div class="progress"><i data-width="${r.usage.month.usedQuota / max * 100}"></i></div></div>`).join('')}</div>`);
}
function upstreamPanel() {
  const rows = data.upstream.channels;
  return panel('上游账户余额', '来自上游服务 · 各渠道按自己的币种显示 · 缓存 10 分钟', rows.length ? table(['渠道', '余额', '状态'], rows.map((r) => `<tr><td>${escapeHTML(r.name)}</td><td class="num">${escapeHTML(r.balance == null ? '未知' : `${r.currency || ''} ${number(r.balance)}`)}</td><td class="model-name">${escapeHTML(r.error || (r.balance == null ? '暂不支持查询' : '已取得'))}</td></tr>`)) : empty('还没有上游渠道', '添加渠道后可查询支持的上游余额。'));
}
function reconciliationPanel(full = false) {
  const recent = data.reports.reports.filter((r) => Date.parse(r.ts) >= Date.now() - 24 * 3600000).slice(0, 20);
  const mismatched = recent.filter((r) => r.delta_quota !== 0).length;
  return panel('用量对账', '最近 24 小时内最多 20 份上报 · 上报不替代 Gateway 账单', `<dl class="detail-list">${detail('已核对', recent.length)}${detail('差异记录', mismatched)}</dl>` + (full ? (data.reports.reports.length ? table(['时间', '成员 / 设备', '模型', '客户端', 'Gateway', '差额'], data.reports.reports.map((r) => `<tr><td>${escapeHTML(date(r.ts))}</td><td>${escapeHTML(data.members.employees.find((e) => e.id === r.employee_id)?.username || `#${r.employee_id}`)}<small>设备 #${escapeHTML(r.device_id ?? '—')}</small></td><td class="model-name">${escapeHTML(r.model || '—')}</td><td class="num">${number(r.client_used_quota)}</td><td class="num">${number(r.authority_used_quota)}</td><td class="num">${number(r.delta_quota)}</td></tr>`)) : empty('尚无设备上报', '成员设备上报后会出现对账记录；缺失上报不代表用量为零。')) : '<a class="button small" href="#diagnostics">查看对账明细</a>'));
}
const keyStatus = (key, member) => key?.pending_action ? 'Gateway 吊销待完成' : key ? (key.revoked_at ? '入网已停用' : '入网密钥有效') : member?.has_active_join_key ? '入网密钥有效' : '未持有有效入网密钥';
function renderRoles() {
  const roles = data.roles.roles, members = data.members.employees;
  return panel('权限组', '内置权限固定；成员调整分组后即时生效。', table(['权限组', '权限', '成员', '管理'], roles.map((r) => `<tr><td><strong>${escapeHTML(r.name)}</strong><small>${r.builtin ? '内置权限组' : '自定义'}</small></td><td class="models">${escapeHTML(r.perms.map((p) => data.roles.permissions.find((v) => v.id === p)?.label || p).join('、') || '无管理权限')}</td><td>${number(members.filter((m) => m.role_id === r.id).length)}</td><td><div class="table-actions">${!r.builtin || r.is_admin ? button('编辑', 'edit-role', r.id, 'keys:write') : ''}${!r.builtin ? button('删除', 'delete-role', r.id, 'keys:write') : ''}</div></td></tr>`))) + panel('分组成员', '每位成员只属于一个权限组。', `<div class="toolbar"><label for="role-filter">权限组<select id="role-filter"><option value="">全部分组</option>${roles.map((r) => `<option value="${r.id}">${escapeHTML(r.name)}</option>`).join('')}</select></label></div>` + table(['成员', '权限组', '入网', '操作'], members.map((m) => `<tr data-role="${m.role_id}"><td>${escapeHTML(m.name || m.username)}<small>${escapeHTML(m.username)}</small></td><td>${escapeHTML(roles.find((r) => r.id === m.role_id)?.name)}</td><td>${escapeHTML(keyStatus(data.join?.keys.find((k) => k.employee_id === m.id), m))}</td><td><div class="table-actions">${m.id === session.employeeId ? pill('当前账号') : button('调整权限组', 'set-role', m.id, 'keys:write')}${button('密钥管理', 'join-key', m.id, 'keys:write')}</div></td></tr>`)));
}
function renderPolicies() {
  return panel('模型策略', '锁定：仅团队模型；白名单：限制范围；自由：允许自配模型。', table(['策略', '模式', '模型范围', '管理'], data.policies.policies.map((p) => `<tr><td>${escapeHTML(p.name)}<small>${escapeHTML(p.note)}</small></td><td>${escapeHTML({ locked: '锁定', allowlist: '白名单', free: '自由' }[p.model_mode])}</td><td class="models">${escapeHTML(models(JSON.parse(p.allowed_models || '[]')).join('、') || '不限制')}</td><td>${button('编辑', 'edit-policy', p.id, 'members:write')}</td></tr>`)));
}
const pluginStatus = (status) => pill({ pending: '待审批', approved: '已通过', rejected: '已驳回' }[status] || status, status === 'approved' ? 'ok' : status === 'rejected' ? 'bad' : 'warn');
function renderPlugins() {
  const rows = data.plugins.plugins;
  return panel('团队插件库', '上传后需审批 · 支持 .tgz / .tar.gz / .zip，最大 32 MB', rows.length ? table(['插件', '状态', '上传', '文件', '操作'], rows.map((p) => `<tr data-search="${escapeHTML(`${p.name} ${p.version} ${p.uploader}`.toLowerCase())}"><td class="model-name"><strong>${escapeHTML(p.name)} · ${escapeHTML(p.version || '未标版本')}</strong><small>${escapeHTML(p.description)}</small>${p.reviewNote ? `<small>审批备注：${escapeHTML(p.reviewNote)}</small>` : ''}</td><td>${pluginStatus(p.status)}</td><td>${escapeHTML(p.uploader)}<small>${escapeHTML(date(p.createdAt))}</small></td><td>${number(Math.ceil(p.size / 1024))} KB<small>${number(p.downloads)} 次下载</small></td><td><div class="table-actions"><a class="button small" href="/api/plugins/${p.id}/file" download>下载</a>${can('plugins:approve') ? button('审批', 'review-plugin', p.id, 'plugins:approve') : ''}${can('plugins:approve') || (p.uploader === session.username && p.status !== 'approved') ? button('删除', 'delete-plugin', p.id) : ''}</div></td></tr>`)) : empty('团队库还是空的', '上传团队使用的插件包，审批通过后供成员下载。'), search('搜索插件、版本或上传者'));
}
function renderDiagnostics() {
  return upstreamPanel() + reconciliationPanel(true) + panel('成员设备回连', '最近回连不等于实时在线；凭据状态以 Control Plane 为准。', table(['成员', '设备数', '入网状态', '查看'], data.members.employees.map((m) => `<tr><td>${escapeHTML(m.username)}</td><td>${number(m.deviceCount)}</td><td>${escapeHTML(keyStatus(null, m))}</td><td>${button('设备与配置', 'member-detail', m.id)}</td></tr>`)));
}
function renderUpdates() {
  const u = data.update.update, running = ['checking', 'updating'].includes(u.phase);
  const controls = can('system:update') && u.enabled ? `<div class="actions"><button class="button" data-action="check-update" data-write data-blocked="${running}" ${running ? 'disabled' : ''}>检测 GitHub 更新</button><button class="button primary" data-action="install-update" data-write data-blocked="${running || !u.available}" ${running || !u.available ? 'disabled' : ''}>更新网关</button></div>` : '';
  return panel('网关业务版本', '包含 Gateway 与 Control Plane；插件发布独立判断。', `<dl class="detail-list">${detail('当前部署', u.currentRevision?.slice(0, 12) || '未取得')}${detail('最新网关发布', u.latest?.version || '未检测到')}${detail('最近检测', date(u.checkedAt))}${detail('状态', { idle: u.available ? '有可用更新' : '已检测', checking: '正在检测', updating: '正在更新', complete: '更新完成', failed: '操作失败', interrupted: '操作中断', disabled: '未启用' }[u.phase] || u.phase)}</dl><p class="update-message" role="status">${escapeHTML(u.message || '等待检测')}</p>${controls}`) + panel('插件与网关分别更新', '服务器每 30 分钟自动检测。点击更新后自动完成部署。', '<p>仅发布新版 DSH 插件不会提示网关更新。网关业务有新发布时，即使插件已更新，旧网关仍会提示。</p><p class="field-help">插件如果需要更高版本的网关接口协议，会提示管理员升级；兼容的插件更新无需同步升级网关。</p><p class="field-help">部署前备份，启动检查失败时回滚。更新期间服务可能短暂中断，后台重启后需要重新登录。</p>');
}
const auditNames = { 'console.login': '登录后台', 'system.check': '检测网关更新', 'system.update': '启动网关更新', 'role.create': '创建权限组', 'role.update': '修改权限组', 'role.delete': '删除权限组', 'policy.create': '创建模型策略', 'policy.update': '修改模型策略', 'token.reconcile-all': '同步模型策略', 'plugin.upload': '上传插件', 'plugin.approve': '审批通过', 'plugin.reject': '驳回插件', 'plugin.delete': '删除插件', 'gateway-key.create': '签发入网密钥', 'gateway-key.deactivate': '停用入网密钥', 'gateway-key.reactivate': '恢复入网密钥', 'gateway-key.reissue': '重建入网密钥', 'gateway-key.delete': '删除入网密钥', 'channel.create': '新增渠道', 'channel.update': '修改渠道', 'channel.delete': '删除渠道', 'pricing.set': '设置价格', 'employee.create': '创建成员', 'employee.quota': '发放额度', 'employee.role': '修改权限组', 'employee.policy': '修改模型策略', 'employee.password': '更新登录密码', 'deny': '权限拒绝' };
function renderAudit() {
  const rows = data.audit.audit;
  return panel('管理操作记录', '最近 100 条 · 操作者来自成员身份', rows.length ? table(['时间', '操作者', '操作', '对象'], rows.map((row) => `<tr data-search="${escapeHTML(`${row.actor} ${row.action} ${row.target}`.toLowerCase())}"><td>${escapeHTML(date(row.ts))}</td><td>${escapeHTML(row.actor)}</td><td>${escapeHTML(auditNames[row.action] || row.action)}</td><td class="model-name">${escapeHTML(row.target || '—')}</td></tr>`)) : empty('还没有管理记录', '成员、渠道、价格和额度的管理操作会留在这里。'), search('搜索操作者或操作'));
}
function bindView() {
  clearTimeout(updateTimer);
  if (page === 'updates') updateTimer = setTimeout(function poll() {
    if (!session || page !== 'updates') return;
    if (busy || $('#editor').open) { updateTimer = setTimeout(poll, 2000); return; }
    void loadPage();
  }, ['checking', 'updating'].includes(data.update.update.phase) ? 2000 : 30000);
  applyBars();
  $('#trend-metric')?.addEventListener('change', (event) => { $('#daily-chart').innerHTML = trend(data.daily.days, event.target.value); applyBars(); });
  $('#usage-period')?.addEventListener('change', (event) => { $('#usage-summary').innerHTML = usageSummary(data.quota.employees.filter((r) => !data.filter || r.username === data.filter), event.target.value, data.quota.currency); });
  $('#role-filter')?.addEventListener('change', (event) => { document.querySelectorAll('tr[data-role]').forEach((row) => { row.hidden = Boolean(event.target.value && row.dataset.role !== event.target.value); }); });
  $('#search')?.addEventListener('input', (event) => {
    const text = event.target.value.trim().toLowerCase();
    document.querySelectorAll('tr[data-search]').forEach((row) => { row.hidden = !row.dataset.search.includes(text); });
  });
  $('#usage-member')?.addEventListener('change', (event) => { void loadPage(event.target.value); });
  document.querySelectorAll('[data-write]').forEach((node) => { node.disabled = busy || node.dataset.blocked === 'true'; });
}
function applyBars() {
  document.querySelectorAll('[data-width]').forEach((node) => { node.style.width = `${Number(node.dataset.width)}%`; });
  const bars = [...document.querySelectorAll('[data-height]')], max = Math.max(...bars.map((bar) => Number(bar.dataset.height)), 1);
  bars.forEach((bar) => { bar.style.height = `${Number(bar.dataset.height) / max * 100}%`; });
}
function pageActions() {
  const extra = { roles: button('添加权限组', 'create-role', '', 'keys:write'), policies: button('添加策略', 'create-policy', '', 'members:write') + button('立即同步到网关', 'reconcile', '', 'members:write'), plugins: button('上传插件', 'upload-plugin'), members: button('立即同步到网关', 'reconcile', '', 'members:write') }[page] || '';
  return `<div class="actions">${extra}<button class="button" id="refresh" type="button">${icon('refresh')}刷新</button>${page === 'channels' && can('channels:write') ? `<button class="button primary" data-action="create-channel" data-write>${icon('plus')}添加渠道</button>` : ''}${page === 'members' && can('members:write') ? `<button class="button primary" data-action="create-member" data-write>${icon('plus')}添加成员</button>` : ''}${page === 'pricing' && can('pricing:write') ? '<button class="button primary" data-action="add-price" data-write>设置模型价格</button>' : ''}</div>`;
}
async function loadPage(filter = '') {
  if (!session) return;
  const generation = ++loadId;
  controller?.abort(); controller = new AbortController();
  const signal = controller.signal;
  $('#view').innerHTML = '<section class="panel loading" aria-label="正在读取数据"><div class="skeleton short"></div><div class="skeleton"></div><div class="skeleton"></div><p class="muted">正在读取最新数据…</p></section>';
  try {
    const value = await request('/admin/session', { signal });
    if (generation !== loadId) return;
    showApp(value);
    if (pagePermission[page] && !can(pagePermission[page])) { location.hash = 'overview'; return; }
    const query = (suffix) => api(suffix, { signal });
    const optional = async (suffix) => { try { return await query(suffix); } catch (e) { if ([401, 403].includes(e.status) || e.name === 'AbortError') throw e; return { unavailable: true, error: e.message }; } };
    let entries;
    if (page === 'overview') entries = [['quota', query('quota')], ['channels', query('channels')], ['daily', query('usage/daily?days=14')], ['health', request('/ready', { signal })], ['byModel', query('usage/by-model?days=30')], ['upstream', query('upstream')], ['reports', query('reports?limit=100')]];
    if (page === 'channels') entries = [['channels', query('channels')], ['upstream', query('upstream')]];
    if (page === 'pricing') entries = [['pricing', query('models')]];
    if (page === 'members') entries = [['members', query('employees')], ['quota', optional('quota')], ['roles', query('roles')], ['policies', query('policies')], ...(can('keys:write') ? [['join', query('join/keys')]] : [])];
    if (page === 'roles') entries = [['roles', query('roles')], ['members', query('employees')], ['join', query('join/keys')]];
    if (page === 'policies') entries = [['policies', query('policies')], ['channels', query('channels')]];
    if (page === 'plugins') entries = [['plugins', request('/api/plugins', { signal })]];
    if (page === 'diagnostics') entries = [['reports', query('reports?limit=100')], ['upstream', query('upstream')], ['members', query('employees')]];
    if (page === 'usage') entries = [['quota', query('quota')], ['daily', query('usage/daily?days=14')], ['byModel', query('usage/by-model?days=30')], ['usage', query(`usage?pageSize=100${filter ? `&username=${encodeURIComponent(filter)}` : ''}`)]];
    if (page === 'updates') entries = [['update', query('update')]];
    if (page === 'audit') entries = [['audit', query('audit?limit=100')]];
    const values = await Promise.all(entries.map(async ([key, promise]) => [key, await promise]));
    if (generation !== loadId || !session) return;
    data = { ...Object.fromEntries(values), filter };
    $('#page-actions').innerHTML = pageActions(); $('#refresh').onclick = () => void loadPage(filter);
    $('#view').innerHTML = ({ overview: renderOverview, channels: renderChannels, pricing: renderPricing, members: renderMembers, usage: renderUsage, roles: renderRoles, policies: renderPolicies, plugins: renderPlugins, diagnostics: renderDiagnostics, updates: renderUpdates, audit: renderAudit })[page]();
    bindView();
  } catch (error) {
    if (error.name === 'AbortError' || generation !== loadId) return;
    if (error.status === 401) { loginScreen(); $('#login-error').textContent = '会话已失效，请重新登录'; $('#login-error').hidden = false; return; }
    $('#view').innerHTML = panel('暂时无法读取', error.message, '<button class="button" id="retry" type="button">重新读取</button>');
    $('#retry').onclick = () => void loadPage(filter);
  }
}
function navigate() {
  clearTimeout(updateTimer);
  if (!session) return;
  page = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
  if (pagePermission[page] && !can(pagePermission[page])) page = 'overview';
  closeMenu(); closeEditor(); $('#notice').hidden = true;
  $('#page-title').textContent = pages[page][0]; $('#crumb-title').textContent = pages[page][0];
  $('#page-description').textContent = pages[page][1]; document.title = `${pages[page][0]} · Fleet 网关管理`;
  $('#page-actions').replaceChildren();
  void loadPage();
}
function closeEditor() { editorRevision++; if ($('#editor').open) $('#editor').close(); $('#editor-fields').replaceChildren(); editorAction = null; }
function edit(title, fields, submit, save = '保存') {
  editorRevision++; $('#editor-title').textContent = title; $('#editor-fields').innerHTML = fields; $('#editor-error').hidden = true;
  $('#save-editor').textContent = save; $('#save-editor').hidden = !submit; $('#save-editor').disabled = busy;
  editorAction = submit; $('#editor').showModal();
}
async function write(suffix, method, body, success) {
  if (busy) return null;
  busy = true; const identity = session?.csrf, currentPage = page;
  document.querySelectorAll('[data-write], #save-editor').forEach((node) => { node.disabled = true; });
  try {
    const result = await (suffix.startsWith('/') ? request(suffix, { method, body }) : api(suffix, { method, body }));
    if (!session || session.csrf !== identity) return null;
    closeEditor();
    if (suffix === '/admin/password' || result.relogin) {
      loginScreen(); $('#login-message').textContent = '密码已更新，请使用新密码登录'; $('#login-message').hidden = false;
      return result;
    }
    if (page === currentPage) await loadPage(data.filter);
    notify(result.pending ? result.message : success, Boolean(result.pending)); return result;
  } catch (error) {
    if (!session || session.csrf !== identity) return null;
    const uncertain = !error.status || error.status >= 500;
    const message = uncertain ? `操作结果待核实：${error.message}。请刷新查看当前状态，不要重复提交。` : error.message;
    if (uncertain) { closeEditor(); await loadPage(data.filter); }
    if ($('#editor').open) { $('#editor-error').textContent = message; $('#editor-error').hidden = false; }
    else notify(message, true);
    return null;
  } finally {
    busy = false; document.querySelectorAll('[data-write], #save-editor').forEach((node) => { node.disabled = node.dataset.blocked === 'true'; });
  }
}
async function editorRead(work, render) {
  const revision = editorRevision, identity = session?.csrf, queryId = ++editorReadId;
  try {
    const value = await work();
    if ($('#editor').open && editorRevision === revision && session?.csrf === identity && queryId === editorReadId) render(value);
  } catch (error) {
    if ($('#editor').open && editorRevision === revision && session?.csrf === identity && queryId === editorReadId) { $('#editor-error').textContent = error.message; $('#editor-error').hidden = false; }
  }
}
function permissionFields(role) {
  return `<fieldset class="permission-list"><legend>权限</legend>${data.roles.permissions.map((p) => `<label><input type="checkbox" name="permission" value="${escapeHTML(p.id)}" ${role?.perms.includes(p.id) ? 'checked' : ''} ${role?.builtin ? 'disabled' : ''}><span>${escapeHTML(p.label)}<small>${escapeHTML(p.hint)}</small></span></label>`).join('')}</fieldset>`;
}
function roleEditor(role = null) {
  edit(role ? `编辑权限组 · ${role.name}` : '添加权限组', field('name', '权限组名称', input('name', role?.name, 'text', 'required maxlength="80"')) + permissionFields(role), async (form) => {
    const perms = [...document.querySelectorAll('[name=permission]:checked')].map((n) => n.value);
    await write(role ? `roles/${role.id}` : 'roles', role ? 'PATCH' : 'POST', { name: form.name, ...(!role?.builtin ? { perms } : {}) }, '权限组已保存');
  });
}
function policyEditor(policy = null) {
  edit(policy ? `编辑策略 · ${policy.name}` : '添加模型策略', (!policy ? field('name', '策略名称', input('name', '', 'text', 'required maxlength="80"')) : '') + field('modelMode', '模型模式', select('modelMode', [{ id: 'locked', name: '锁定 · 仅团队模型' }, { id: 'allowlist', name: '白名单' }, { id: 'free', name: '自由 · 可自配模型' }], policy?.model_mode || 'locked')) + field('allowedModels', '模型白名单', `<textarea id="field-allowedModels" name="allowedModels">${escapeHTML(policy ? JSON.parse(policy.allowed_models || '[]').join(', ') : '')}</textarea>`, '锁定和白名单模式至少填写一个模型；英文逗号分隔。') + `<p class="field-help">渠道中的模型：${escapeHTML([...new Set(data.channels.channels.flatMap((c) => models(c.models)))].join('、') || '尚无' )}</p>` + field('note', '备注', input('note', policy?.note)), (form) => write(policy ? `policies/${policy.id}` : 'policies', policy ? 'PATCH' : 'POST', { ...form, allowedModels: models(form.allowedModels) }, '策略已保存；可立即同步到网关'));
}
async function manageKey(member) {
  const generation = loadId, identity = session.csrf;
  try {
    const result = await api('join/keys');
    if (!session || session.csrf !== identity || generation !== loadId) return;
    data.join = result;
    const key = result.keys.find((k) => k.employee_id === member.id);
    const self = member.id === session.employeeId;
    const blocked = key?.pending_action || self;
    const control = (label, action) => `<button class="button small" type="button" data-action="${action}" data-id="${key?.id}" data-write data-blocked="${Boolean(blocked)}" ${blocked ? 'disabled' : ''}>${label}</button>`;
    edit(`入网密钥 · ${member.username}`, `<p>${keyStatus(key, member)}</p>${key?.pending_action ? '<p class="error">旧凭据已在本地失效，Gateway 吊销正在自动重试。完成前不能交付密钥或执行其他动作。</p>' : ''}${key ? `<div class="key-actions">${!key.pending_action && !key.revoked_at ? button('查看密钥', 'reveal-key', key.id) : ''}${control(key.revoked_at ? '恢复接入' : '停用接入', key.revoked_at ? 'reactivate-key' : 'deactivate-key')}${control('重建密钥', 'reissue-key')}${control('永久删除', 'delete-key')}</div>${self ? '<p class="field-help">自己的密钥请由另一位管理员管理。</p>' : ''}<p class="field-help">停用与重建会使旧设备凭据失效；恢复后需要重新入网。账号密码登录独立于入网密钥。</p>` : button('签发入网密钥', 'issue-key', member.id, 'keys:write')}`, null);
  } catch (error) { notify(error.message, true); }
}
function trialFields() {
  return `<div class="form-grid trial-fields">${['p', 'cr', 'c'].map((name, i) => field(name, ['未缓存输入 tokens', '缓存命中 tokens', '输出 tokens'][i], input(name, i === 0 ? 1000000 : 0, 'number', 'min="0" max="1000000000000" step="1" required'))).join('')}</div>`;
}
const trialUsage = () => Object.fromEntries(['p', 'cr', 'c'].map((k) => [k, Number($(`#field-${k}`).value)]));
function curveEditor(model) {
  edit(`24 小时价格曲线 · ${model}`, trialFields() + '<div id="price-result" role="status">正在读取计价结果…</div>', () => readCurve(), '刷新曲线');
  const readCurve = () => editorRead(() => api(`models/curve?${new URLSearchParams({ model, ...trialUsage() })}`), (r) => {
    $('#price-result').innerHTML = `<p class="field-help">UTC 小时 · 当前 ${r.currentUtcHour}:00 · 使用已保存的计价规则</p><div class="chart" role="img" aria-label="24 小时试算费用">${r.points.map((v) => `<div class="chart-column"><i data-height="${v.usd ?? 0}" title="${escapeHTML(`${v.hour}:00 · ${v.tier || '默认'} · ${v.usd == null ? v.error : `USD ${v.usd}`}`)}"></i></div>`).join('')}</div>` + table(['UTC', '档位', '试算费用（USD）'], r.points.map((v) => `<tr><td>${v.hour}:00${v.hour === r.currentUtcHour ? ' · 当前' : ''}</td><td>${escapeHTML(v.tier || '默认')}</td><td class="num">${escapeHTML(v.usd == null ? v.error : v.usd.toFixed(6))}</td></tr>`));
    applyBars();
  });
  void readCurve();
}
function pluginUploadEditor() {
  let uploading = false;
  edit('上传团队插件', field('name', '插件名称', input('name', '', 'text', 'required maxlength="100"')) + field('version', '版本', input('version', '', 'text', 'maxlength="60"')) + field('description', '说明', '<textarea id="field-description" name="description" maxlength="2000"></textarea>') + field('archive', '插件包', input('archive', '', 'file', 'required accept=".tgz,.tar.gz,.zip"'), '最大 32 MB；上传后等待审批。'), async (form) => {
    if (uploading) return;
    uploading = true; $('#save-editor').disabled = true;
    try {
      const file = form.archive, revision = editorRevision, identity = session.csrf;
      if (!file?.size || file.size > data.plugins.maxBytes || !/\.(tgz|tar\.gz|zip)$/i.test(file.name)) throw new Error('请选择有效的 .tgz / .tar.gz / .zip 插件包，大小不超过 32 MB');
      const encoded = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.onerror = () => reject(new Error('读取文件失败，请重新选择')); reader.readAsDataURL(file); });
      if (!session || session.csrf !== identity || editorRevision !== revision) return;
      await write('/api/plugins', 'POST', { name: form.name, version: form.version, description: form.description, filename: file.name, data: encoded }, '插件已上传，等待审批');
    } finally { uploading = false; if ($('#editor').open) $('#save-editor').disabled = busy; }
  }, '上传插件');
}
function setupCatalog() {
  void editorRead(async () => catalog || (catalog = await request('/admin/assets/vendor-presets.json')), (result) => {
    const selectNode = $('#field-vendor');
    selectNode.innerHTML = '<option value="">自定义 / 保留当前配置</option>' + result.presets.map((p) => `<option value="${escapeHTML(p.id)}">${escapeHTML(p.name)}${p.compat && !p.pathSuspect ? '' : ' · 请核对兼容性'}</option>`).join('');
    selectNode.onchange = () => {
      const preset = result.presets.find((p) => p.id === selectNode.value);
      $('#model-picker').replaceChildren(); $('#catalog-hint').textContent = '';
      if (!preset) return;
      $('#field-name').value = preset.name; $('#field-type').value = preset.channelType; $('#field-baseURL').value = preset.baseURL;
      $('#catalog-hint').textContent = `目录更新：${new Date(result.generatedAt).toLocaleDateString('zh-CN')}；最终请求：${preset.endpoint}。${!preset.compat ? `目录协议为 ${preset.api}，请确认支持 chat/completions。` : ''}${preset.pathSuspect ? '地址带其他版本路径，请核对最终请求地址。' : ''}${preset.needsTemplate ? '请补全地址中的占位符。' : ''}`;
      $('#model-picker').innerHTML = '<input id="model-search" type="search" placeholder="搜索目录模型" aria-label="搜索目录模型">' + `<div class="model-options">${preset.models.map((m) => `<label data-model-name="${escapeHTML(`${m.id} ${m.name}`.toLowerCase())}"><input type="checkbox" value="${escapeHTML(m.id)}" ${models($('#field-models').value).includes(m.id) ? 'checked' : ''}><span>${escapeHTML(m.name)}<small>${escapeHTML(m.id)}</small></span></label>`).join('')}</div>`;
      $('#model-search').oninput = (e) => { document.querySelectorAll('[data-model-name]').forEach((n) => { n.hidden = !n.dataset.modelName.includes(e.target.value.toLowerCase()); }); };
      $('#model-picker').onchange = (e) => {
        if (e.target.type !== 'checkbox') return;
        const selected = new Set(models($('#field-models').value));
        if (e.target.checked) selected.add(e.target.value); else selected.delete(e.target.value);
        $('#field-models').value = [...selected].join(', ');
      };
    };
    $('#field-models').oninput = () => { document.querySelectorAll('#model-picker input[type=checkbox]').forEach((n) => { n.checked = models($('#field-models').value).includes(n.value); }); };
  });
}

function channelEditor(channel = null) {
  const c = channel || { type: 'openai', baseURL: 'https://api.openai.com', priority: 0, weight: 1, models: '' };
  edit(channel ? `编辑渠道 · ${c.name}` : '添加渠道', `<div class="form-grid"><div class="full">${field('vendor', '厂商预设', '<select id="field-vendor"><option>正在读取目录…</option></select>')}<p id="catalog-hint" class="field-help"></p><div id="model-picker"></div></div><div>${field('name', '渠道名称', input('name', c.name, 'text', 'required maxlength="80"'))}</div><div>${field('type', '渠道类型', select('type', [{id:'openai',name:'OpenAI 兼容'},{id:'deepseek',name:'DeepSeek'}], c.type))}</div><div class="full">${field('baseURL', '上游地址', input('baseURL', c.baseURL || c.base_url, 'url', 'required'), '填写支持 OpenAI 兼容 /v1/chat/completions 的服务地址。')}</div><div class="full">${field('apiKey', channel ? '更换密钥（留空保留原密钥）' : 'API 密钥', input('apiKey', '', 'password', `autocomplete="new-password" ${channel ? '' : 'required'}`))}</div><div class="full">${field('models', '支持的模型', `<textarea id="field-models" name="models" required placeholder="deepseek-chat, deepseek-reasoner">${escapeHTML(models(c.models).join(', '))}</textarea>`, '多个模型用英文逗号分隔；名称需要与上游一致。')}</div><div>${field('priority', '优先级', input('priority', c.priority, 'number', 'step="1" required'))}</div><div>${field('weight', '权重', input('weight', c.weight, 'number', 'min="1" step="1" required'))}</div></div>`, async (form) => {
    const body = { ...form, models: models(form.models), priority: Number(form.priority), weight: Number(form.weight) };
    if (channel && !body.apiKey) delete body.apiKey;
    await write(channel ? `channels/${channel.id}` : 'channels', channel ? 'PATCH' : 'POST', body, `渠道「${form.name}」已保存`);
  });
  setupCatalog();
}
function pricingEditor(model = '') {
  const found = data.pricing.models.find((row) => row.model_name === model);
  edit('设置模型价格', field('model', '模型名称', input('model', model, 'text', `required ${model ? 'readonly' : ''}`)) + field('expr', '计价表达式', `<textarea id="field-expr" name="expr" required spellcheck="false" placeholder="p * 0.28 + cr * 0.028 + c * 0.42">${escapeHTML(found?.expr || '')}</textarea>`, 'p 是缓存未命中的输入 tokens，cr 是缓存命中 tokens，c 是输出 tokens。系数单位为 USD / 百万 tokens；Gateway 会自动除以一百万，保存前校验表达式。') + trialFields() + button('试算表达式', 'preview-price') + '<p id="price-result" class="field-help" role="status"></p>', async (form) => {
    await write(`models/${encodeURIComponent(form.model.trim())}`, 'PUT', { expr: form.expr, usage: trialUsage() }, `模型「${form.model}」价格已更新`);
  });
}
async function action(name, id) {
  if (busy) return;
  const channel = data.channels?.channels.find((row) => String(row.id) === id);
  const member = data.members?.employees.find((row) => String(row.id) === id);
  if (name === 'check-update') return write('update/check', 'POST', {}, '正在检测网关更新');
  if (name === 'install-update') {
    const revision = data.update.update.latest?.revision;
    if (!data.update.update.available || !revision) return;
    edit('更新网关', `<p>更新到 ${escapeHTML(revision.slice(0, 12))}。将先备份，再构建部署；启动检查失败时回滚。</p><p class="field-help">服务可能短暂中断，更新后需重新登录。</p>`, () => write('update', 'POST', { revision }, '更新任务已启动；正在自动备份和部署。'), '开始更新'); return;
  }
  if (name === 'create-role') return roleEditor();
  if (name === 'edit-role') return roleEditor(data.roles.roles.find((r) => String(r.id) === id));
  if (name === 'delete-role') {
    const role = data.roles.roles.find((r) => String(r.id) === id);
    edit('删除权限组', `<p>确认删除「${escapeHTML(role.name)}」？仍有成员的分组不能删除。</p>`, () => write(`roles/${id}`, 'DELETE', undefined, '权限组已删除'), '确认删除'); return;
  }
  if (name === 'set-role' && member) {
    edit(`权限组 · ${member.username}`, field('roleId', '权限组', select('roleId', data.roles.roles, member.role_id)), (form) => write(`employees/${id}/role`, 'PATCH', { roleId: Number(form.roleId) }, '成员权限组已更新')); return;
  }
  if (name === 'create-policy') return policyEditor();
  if (name === 'edit-policy') return policyEditor(data.policies.policies.find((p) => String(p.id) === id));
  if (name === 'reconcile') {
    edit('立即同步到网关', '<p>将所有成员当前的模型策略应用到网关设备令牌。</p>', async () => {
      const result = await write('reconcile', 'POST', {}, '策略已同步到网关');
      if (result) { const errors = result.results.filter((r) => r.error); notify(errors.length ? `同步完成，${errors.length} 台设备失败：${errors.map((r) => `${r.employee} #${r.deviceId}：${r.error}`).join('；')}` : `同步完成，检查了 ${result.results.length} 台设备`, Boolean(errors.length)); }
    }, '确认同步'); return;
  }
  if (name === 'member-detail' && member) {
    edit(`成员详情 · ${member.username}`, '<p>正在读取设备和配置…</p>', null);
    void editorRead(() => api(`employees/${id}`), (r) => {
      $('#editor-fields').innerHTML = `<dl class="detail-list">${detail('权限组', data.roles?.roles.find((v) => v.id === r.employee.role_id)?.name || session.role && r.employee.id === session.employeeId && session.role || `#${r.employee.role_id}`)}${detail('模型策略', r.employee.policy_name)}${detail('配置版本', r.configVersion)}${detail('账号 ID', `#${r.employee.novaflow_user_id ?? r.employee.gateway_user_id ?? '—'}`)}</dl><h3 class="subheading">已接入设备</h3>` + (r.devices.length ? table(['设备 / profile', '凭据状态', '最近回连'], r.devices.map((d) => `<tr><td>${escapeHTML(d.label || `#${d.id}`)}<small>${escapeHTML(d.profile || '默认 profile')}</small></td><td>${pill(d.revoked_at ? '已吊销' : '有效', d.revoked_at ? 'bad' : 'ok')}</td><td>${escapeHTML(date(d.last_seen))}</td></tr>`)) : empty('尚无接入设备', '成员使用入网密钥接入 DSH 后会出现设备记录。'));
    }); return;
  }
  if (name === 'join-key' && member) return manageKey(member);
  if (name === 'reveal-key') {
    const key = data.join.keys.find((k) => String(k.id) === id);
    if (key && !key.pending_action && !key.revoked_at) showKey(data.members.employees.find((m) => m.id === key.employee_id).username, key.token);
    return;
  }
  if (['issue-key', 'deactivate-key', 'reactivate-key', 'reissue-key', 'delete-key'].includes(name)) {
    const issuing = name === 'issue-key', key = data.join?.keys.find((k) => String(k.id) === id);
    const labels = { 'issue-key': '签发入网密钥', 'deactivate-key': '停用入网', 'reactivate-key': '恢复入网', 'reissue-key': '重建入网密钥', 'delete-key': '永久删除密钥' };
    edit(labels[name], `<p>${name === 'delete-key' ? '永久删除后无法恢复，之后需要签发新密钥。' : name === 'reactivate-key' ? '恢复后需要重新入网取得新的 Gateway 凭据。' : issuing ? '为成员签发入网密钥，仅用于 DSH 接入。' : '此操作会使旧设备凭据失效。'}账号密码登录不受影响。</p>`, async () => {
      const result = await write(issuing ? 'join/keys' : `join/keys/${id}${name === 'delete-key' ? '' : `/${name.replace('-key', '')}`}`, name === 'delete-key' ? 'DELETE' : 'POST', issuing ? { employeeId: Number(id) } : {}, `${labels[name]}已完成`);
      if (result?.key?.token && !result.pending) showKey(data.members.employees.find((m) => m.id === (key?.employee_id || Number(id))).username, result.key.token);
    }, '确认操作'); return;
  }
  if (name === 'copy-key') {
    try { await navigator.clipboard.writeText($('#field-key').value); $('#key-copy-status').textContent = '已复制'; }
    catch { $('#field-key').select(); $('#key-copy-status').textContent = '请复制已选中的密钥'; }
    return;
  }
  if (name === 'price-curve') return curveEditor(id);
  if (name === 'preview-price') {
    $('#editor-error').hidden = true;
    if (!$('#editor-form').reportValidity()) return;
    void editorRead(() => api('models/preview', { method: 'POST', body: { expr: $('#field-expr').value, usage: trialUsage() } }), (r) => {
      if (!r.preview.ok) throw new Error(r.preview.error || '计价表达式无效');
      $('#price-result').textContent = `试算费用：USD ${Number(r.preview.usd).toFixed(6)} · ${r.preview.quota} quota · ${r.preview.tier || '默认档位'}`;
    }); return;
  }
  if (name === 'upload-plugin') return pluginUploadEditor();
  if (name === 'review-plugin') {
    const plugin = data.plugins.plugins.find((p) => String(p.id) === id);
    edit(`审批插件 · ${plugin.name}`, field('approve', '审批结果', select('approve', [{ id: 'true', name: '通过 · 上架' }, { id: 'false', name: '驳回 · 下架' }])) + field('note', '审批备注', '<textarea id="field-note" name="note" maxlength="2000"></textarea>'), (form) => write(`/api/plugins/${id}/review`, 'POST', { approve: form.approve === 'true', note: form.note }, '审批结果已保存')); return;
  }
  if (name === 'delete-plugin') {
    const plugin = data.plugins.plugins.find((p) => String(p.id) === id);
    edit('删除团队插件', `<p>确认删除「${escapeHTML(plugin.name)}」${escapeHTML(plugin.version)}？</p>`, () => write(`/api/plugins/${id}`, 'DELETE', undefined, '插件已删除'), '确认删除'); return;
  }
  if (name === 'change-password' || (name === 'reset-password' && member)) {
    const changing = name === 'change-password';
    edit(changing ? '修改登录密码' : `重置登录密码 · ${member.username}`,
      (changing ? field('currentPassword', '当前密码', input('currentPassword', '', 'password', 'required autocomplete="current-password" maxlength="128"')) : '') +
      field('password', '新密码', input('password', '', 'password', 'required autocomplete="new-password" minlength="12" maxlength="128"'), '使用 12–128 个字符。保存后，该账号的网页会话会失效。') +
      field('confirmPassword', '再次输入新密码', input('confirmPassword', '', 'password', 'required autocomplete="new-password" minlength="12" maxlength="128"')),
      async (form) => {
        if (form.password !== form.confirmPassword) { $('#editor-error').textContent = '两次输入的密码不一致'; $('#editor-error').hidden = false; return; }
        await write(changing ? '/admin/password' : `employees/${id}/password`, 'POST', { password: form.password, ...(changing ? { currentPassword: form.currentPassword } : {}) }, '登录密码已更新');
      }, changing ? '修改密码' : '重置密码'); return;
  }
  if (name === 'create-channel') return channelEditor();
  if (name === 'edit-channel' && channel) return channelEditor(channel);
  if (name === 'add-price') return pricingEditor();
  if (name === 'edit-price') return pricingEditor(id);
  if (name === 'toggle-channel' && channel) {
    edit(channel.status === 1 ? '停用渠道' : '启用渠道', `<p>确认${channel.status === 1 ? '停用' : '启用'}渠道「${escapeHTML(channel.name)}」？${channel.status === 1 ? '后续调用将不再路由到此渠道。' : ''}</p>`, () => write(`channels/${id}`, 'PATCH', { status: channel.status === 1 ? 2 : 1 }, '渠道状态已更新'), '确认'); return;
  }
  if (name === 'delete-channel' && channel) {
    edit('删除渠道', `<p>确认删除「${escapeHTML(channel.name)}」？删除后需要重新添加才能使用。</p>`, () => write(`channels/${id}`, 'DELETE', undefined, '渠道已删除'), '确认删除'); return;
  }
  if (name === 'create-member') {
    edit('添加成员', field('username', '用户名', input('username', '', 'text', 'required pattern="[a-z0-9_\\-]+" maxlength="60"'), '使用小写英文字母、数字、下划线或短横线。') + field('name', '显示名', input('name', '', 'text', 'maxlength="80"')) + field('policyId', '模型策略', select('policyId', data.policies.policies)) + (can('keys:write') ? field('roleId', '权限组', select('roleId', data.roles.roles, data.roles.roles.find((row) => row.name === '成员')?.id)) : '') + field('quotaUsd', '初始额度（USD）', input('quotaUsd', 0, 'number', 'min="0" step="any" required')), async (form) => { const created = await write('employees', 'POST', { ...form, policyId: Number(form.policyId), ...(form.roleId ? { roleId: Number(form.roleId) } : {}), quotaUsd: Number(form.quotaUsd) }, '成员已创建。可继续发放额度和签发入网密钥。');
      if (created) edit(`成员已创建 · ${created.employee.username}`, field('newUsername', '账号', input('newUsername', created.employee.username, 'text', 'readonly')) + field('initialPassword', '初始登录密码', input('initialPassword', created.gatewayPassword, 'text', 'readonly autocomplete="off"'), '请记录并交给对应成员；仅拥有看板权限的成员能登录后台。管理员也可重置密码。') + button('继续签发入网密钥', 'join-key', created.employee.id, 'keys:write'), null);
    }, '创建成员'); return;
  }
  if (name === 'grant-quota' && member) {
    edit(`发放额度 · ${member.username}`, field('usd', '追加额度（USD）', input('usd', '', 'number', 'min="0.0001" step="any" required'), '增加成员的网关账号额度，不改变已经产生的用量。'), (form) => write(`employees/${id}/quota`, 'POST', { usd: Number(form.usd) }, `已为 ${member.username} 发放 ${form.usd} USD 额度`), '确认发放'); return;
  }
  if (name === 'set-policy' && member) {
    edit(`模型策略 · ${member.username}`, field('policyId', '允许使用的模型策略', select('policyId', data.policies.policies, member.policy_id)), (form) => write(`employees/${id}/policy`, 'PATCH', { policyId: Number(form.policyId) }, '模型策略已更新，设备下次同步时应用')); return;
  }

}
function showKey(username, token) {
  edit(`入网密钥 · ${username}`, field('key', 'Join Key', `<textarea id="field-key" readonly spellcheck="false">${escapeHTML(token)}</textarea>`, '仅用于 DSH 入网，请只交给对应成员。关闭后清除显示。') + button('复制密钥', 'copy-key') + '<p id="key-copy-status" role="status"></p>', null);
  $('#field-key').select();
}
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const submit = $('#login-form button[type=submit]'); submit.disabled = true; submit.textContent = '正在登录…'; $('#login-error').hidden = true; $('#login-message').hidden = true;
  try {
    const value = await request('/admin/session', { method: 'POST', body: { username: $('#login-username').value, password: $('#login-password').value } });
    $('#login-password').value = ''; $('#login-message').hidden = true; showApp(value); navigate();
  } catch (error) { $('#login-error').textContent = error.message; $('#login-error').hidden = false; }
  finally { submit.disabled = false; submit.textContent = '进入管理后台'; }
});
$('#logout').onclick = async () => {
  $('#logout').disabled = true;
  try { await request('/admin/session', { method: 'DELETE' }); loginScreen(); }
  catch (error) { if ([401, 403].includes(error.status)) loginScreen(); else notify(`退出失败：${error.message}，请重试。`, true); }
  finally { $('#logout').disabled = false; }
};
$('#editor-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (!editorAction || busy) return;
  try { await editorAction(Object.fromEntries(new FormData(event.currentTarget))); }
  catch (error) { if ($('#editor').open) { $('#editor-error').textContent = error.message; $('#editor-error').hidden = false; } }
});
$('#close-editor').onclick = closeEditor; $('#cancel-editor').onclick = closeEditor;
$('#editor').addEventListener('cancel', () => { editorRevision++; $('#editor-fields').replaceChildren(); editorAction = null; });
$('#theme').innerHTML = icon('theme'); $('#menu').innerHTML = icon('menu'); $('#close-editor').innerHTML = icon('close');
$('.skip-link').onclick = (event) => { event.preventDefault(); $('#content').focus(); };
$('#theme').onclick = toggleTheme; $('#login-theme').onclick = toggleTheme;
$('#menu').onclick = () => { $('#app').classList.toggle('nav-open'); const open = $('#app').classList.contains('nav-open'); $('#backdrop').hidden = !open; $('#menu').setAttribute('aria-expanded', String(open)); };
$('#backdrop').onclick = closeMenu;
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenu(); });
document.addEventListener('click', (event) => { const target = event.target.closest('[data-action]'); if (target && !target.disabled) void action(target.dataset.action, target.dataset.id || ''); });
window.addEventListener('hashchange', navigate);
window.addEventListener('pageshow', (event) => { if (event.persisted && session) void loadPage(); });
theme();
void request('/admin/session').then((value) => { showApp(value); navigate(); }).catch((error) => { if (error.status !== 401) { $('#login-error').textContent = error.message; $('#login-error').hidden = false; } });
