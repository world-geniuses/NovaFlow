// NovaFlow account settings for the DSH Web client.
// The Host owns the account session and forwards authenticated calls to NovaFlow Account.
window.__ModuleLoader__.load({
  id: 'novaflow-web-account',
  factory: (require) => {
function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const CSS = `
.nf-account{display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary,#0f1115);font:13px/1.6 system-ui,sans-serif}
.nf-account h2,.nf-account h3,.nf-account p{margin:0}
.nf-card{display:flex;flex-direction:column;gap:12px;padding:18px 20px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,#00000029));border-radius:var(--dsw-radius-xl,20px);background:var(--dsw-alias-settings-card-fill,transparent)}
.nf-row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.nf-muted{color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;line-height:18px}
.nf-title{font-size:20px;font-weight:500;line-height:28px}
.nf-number{font-size:24px;font-weight:500;line-height:32px;font-variant-numeric:tabular-nums}
.nf-grid{display:flex;flex-wrap:wrap;gap:10px}
.nf-stat{display:flex;flex-direction:column;gap:2px;min-width:150px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,#0000001a);border-radius:12px}
.nf-field{display:flex;flex-direction:column;gap:6px}
.nf-input{height:34px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3,#0000001f);border-radius:10px;background:transparent;color:inherit;font:inherit;outline:none}
.nf-input:focus{border-color:var(--dsw-alias-state-business-primary,#4176e6)}
.nf-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.nf-button{display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 14px;border:.5px solid var(--dsw-alias-border-l3,#0000001f);border-radius:10px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.nf-button:disabled{opacity:.45;cursor:default}
.nf-primary{background:var(--dsw-alias-button-primary-fill,#0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}
.nf-error{color:var(--dsw-alias-state-error-primary,#ec1313);font-size:12px}
.nf-members{display:flex;flex-direction:column;gap:8px}
.nf-member{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:8px;border-top:.5px solid var(--dsw-alias-border-l2,#0000001a)}
.nf-member-info{display:flex;flex-direction:column;gap:2px;min-width:0}
.nf-limit{width:96px;flex:none}
`

function apply(ctx) {
  const React = require('react')
  const h = React.createElement

  async function api(path, init = {}) {
    const response = await fetch(path, {
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...init,
    })
    const value = await response.json().catch(() => ({}))
    if (!response.ok || value.ok === false) {
      const error = new Error(value.error || `HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    return value
  }

  function openOrder(order) {
    if (!order || typeof order.payUrl !== 'string' || order.payUrl === '') return
    const form = document.createElement('form')
    form.method = 'post'
    form.action = order.payUrl
    form.target = '_blank'
    form.rel = 'noopener'
    for (const [key, value] of Object.entries(order.fields || {})) {
      const input = document.createElement('input')
      input.type = 'hidden'
      input.name = key
      input.value = value
      form.append(input)
    }
    document.body.append(form)
    form.submit()
    form.remove()
  }

  function NovaFlowAccountPage() {
    const [state, setState] = React.useState(null)
    const [error, setError] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [username, setUsername] = React.useState('')
    const [password, setPassword] = React.useState('')
    const [email, setEmail] = React.useState('')
    const [notice, setNotice] = React.useState('')

    const load = React.useCallback(async () => {
      try {
        setState(await api('/api/novaflow/state'))
        setError('')
      } catch (reason) {
        if (reason.status === 401) { setState(null); setError(''); return }
        setError(String(reason.message || reason))
      }
    }, [])

    React.useEffect(() => { void load() }, [load])

    const run = async (work) => {
      if (busy) return
      setBusy(true); setError(''); setNotice('')
      try { await work() } catch (reason) { setError(String(reason.message || reason)) }
      finally { setBusy(false) }
    }

    const login = () => run(async () => {
      const next = await api('/api/novaflow/login', { method: 'POST', body: JSON.stringify({ username: username.trim(), password }) })
      setState(next); setPassword('')
    })
    const logout = () => run(async () => {
      await api('/api/novaflow/logout', { method: 'POST', body: '{}' })
      setState(null); setNotice('')
    })
    const invite = () => run(async () => {
      const value = await api('/api/novaflow/team/invite', { method: 'POST', body: JSON.stringify({ email: email.trim() }) })
      setEmail('')
      setNotice(value.link ? `邀请已发送：${value.link}` : '邀请已发送')
      await load()
    })
    const setLimit = (userId, limitPoints) => run(async () => {
      await api('/api/novaflow/team/limit', { method: 'POST', body: JSON.stringify({ userId, limitPoints }) })
      setNotice('限额已更新')
      await load()
    })
    const topup = (amount, team) => run(async () => {
      const value = await api(team ? '/api/novaflow/team/topup' : '/api/novaflow/topup', { method: 'POST', body: JSON.stringify({ amount }) })
      openOrder(value.order)
      setNotice('已打开支付页面；支付完成后刷新查看')
    })
    const plan = () => run(async () => {
      const value = await api('/api/novaflow/team/plan', { method: 'POST', body: '{}' })
      openOrder(value.order)
      setNotice('已打开支付页面；支付完成后刷新查看')
    })

    if (state === null) {
      return h('div', { className: 'nf-account' },
        h('style', null, CSS),
        h('section', { className: 'nf-card' },
          h('h2', { className: 'nf-title' }, 'NovaFlow 账号'),
          h('p', { className: 'nf-muted' }, '使用 NovaFlow 账号登录；账号必须已加入团队。'),
          h('label', { className: 'nf-field' }, h('span', { className: 'nf-muted' }, '账号'),
            h('input', { className: 'nf-input', value: username, autoComplete: 'username', placeholder: '用户名或邮箱', onChange: (event) => setUsername(event.target.value) })),
          h('label', { className: 'nf-field' }, h('span', { className: 'nf-muted' }, '密码'),
            h('input', { className: 'nf-input', type: 'password', value: password, autoComplete: 'current-password', placeholder: 'NovaFlow 账号密码', onChange: (event) => setPassword(event.target.value) })),
          h('div', { className: 'nf-actions' },
            h('button', { className: 'nf-button nf-primary', disabled: busy || !username.trim() || !password, onClick: () => void login() }, busy ? '登录中…' : '登录')),
          error ? h('p', { className: 'nf-error' }, error) : null))
    }

    const account = state.account
    const team = state.team
    const packages = state.teamTopup?.packages?.length ? state.teamTopup : state.topup
    return h('div', { className: 'nf-account' },
      h('style', null, CSS),
      h('section', { className: 'nf-card' },
        h('div', { className: 'nf-row' },
          h('div', null,
            h('h2', { className: 'nf-title' }, account.displayName || account.username),
            h('p', { className: 'nf-muted' }, `${account.username}${account.email ? ` · ${account.email}` : ''}`)),
          h('div', { className: 'nf-actions' },
            h('button', { className: 'nf-button', onClick: () => void load(), disabled: busy }, '刷新'),
            h('button', { className: 'nf-button', onClick: () => void logout(), disabled: busy }, '退出登录'))),
        h('div', { className: 'nf-grid' },
          h('div', { className: 'nf-stat' }, h('span', { className: 'nf-muted' }, '个人积分'), h('strong', { className: 'nf-number' }, String(account.balance))))),
      team === null
        ? h('section', { className: 'nf-card' },
            h('h3', { className: 'nf-title' }, '团队版'),
            h('p', { className: 'nf-muted' }, '开通团队版 1999/年，可邀请 100 名成员，共享团队积分池。'),
            h('div', { className: 'nf-actions' }, h('button', { className: 'nf-button nf-primary', disabled: busy, onClick: () => void plan() }, '开通团队版')))
        : h('section', { className: 'nf-card' },
            h('div', { className: 'nf-row' },
              h('div', null,
                h('h3', { className: 'nf-title' }, team.name),
                h('p', { className: 'nf-muted' }, `${team.role === 'owner' ? '管理员' : '成员'} · ${team.status === 'active' ? '有效' : '已到期'}`)),
              h('span', { className: 'nf-muted' }, `到期 ${new Date(team.expiresAt * 1000).toLocaleDateString()}`)),
            h('div', { className: 'nf-grid' },
              h('div', { className: 'nf-stat' }, h('span', { className: 'nf-muted' }, '团队积分'), h('strong', { className: 'nf-number' }, String(team.balance)), h('span', { className: 'nf-muted' }, `冻结 ${team.held}`)),
              h('div', { className: 'nf-stat' }, h('span', { className: 'nf-muted' }, '我的月限额'), h('strong', { className: 'nf-number' }, team.monthlyLimit === null ? '不限' : String(team.monthlyLimit)), h('span', { className: 'nf-muted' }, `本月已用 ${team.monthlyUsed}`))),
            team.role === 'owner' ? h('div', { className: 'nf-actions' },
              packages.packages.slice(0, 6).map((item) => h('button', { key: item.points, className: 'nf-button', disabled: busy, onClick: () => void topup(item.points, true) }, `${item.name || `${item.points} 积分`}${item.money ? ` · ¥${item.money}` : ''}`)),
              h('button', { className: 'nf-button', disabled: busy, onClick: () => void plan() }, '续费团队版')) : null,
            team.role === 'owner' ? h('div', { className: 'nf-field' },
              h('span', { className: 'nf-muted' }, '邀请成员'),
              h('div', { className: 'nf-actions' },
                h('input', { className: 'nf-input', value: email, placeholder: '成员邮箱', onChange: (event) => setEmail(event.target.value) }),
                h('button', { className: 'nf-button nf-primary', disabled: busy || !email.trim(), onClick: () => void invite() }, '发送邀请'))) : null,
            team.role === 'owner' && team.members.length ? h('div', { className: 'nf-members' },
              h('h4', null, `成员 ${team.members.length}`),
              team.members.map((member) => h('div', { key: member.userId, className: 'nf-member' },
                h('div', { className: 'nf-member-info' },
                  h('strong', null, member.displayName || member.username),
                  h('span', { className: 'nf-muted' }, `${member.role === 'owner' ? '管理员' : '成员'} · 已用 ${member.usedPoints}`)),
                h('div', { className: 'nf-actions' },
                  h('input', { className: 'nf-input nf-limit', type: 'number', min: '0', defaultValue: member.limitPoints === null ? '' : String(member.limitPoints), placeholder: '不限' }),
                  h('button', { className: 'nf-button', disabled: busy, onClick: (event) => {
                    const input = event.currentTarget.parentElement.querySelector('input')
                    const value = input.value.trim()
                    void setLimit(member.userId, value === '' ? null : Number(value))
                  } }, '保存限额'))))) : null),
      notice ? h('p', { className: 'nf-muted' }, notice) : null,
      error ? h('p', { className: 'nf-error' }, error) : null)
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'novaflow-account', order: 5, label: () => 'NovaFlow 账号',
  }, NovaFlowAccountPage))
}

    return { inject: ['slots'], apply }
  },
})
