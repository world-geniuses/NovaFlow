import { wallet } from './points.mjs'
import { topUpItems, zpayEnabled } from './zpay.mjs'

function roleNumber(role) {
  if (role === 'root') return 100
  if (role === 'admin') return 10
  return 1
}

export function siteStatus(config) {
  return {
    success: true,
    message: '',
    data: {
      quota_per_unit: 1,
      quota_display_type: 'CUSTOM',
      custom_currency_symbol: '积分',
      custom_currency_exchange_rate: 1,
      display_in_currency: true,
      usd_exchange_rate: 1,
      price: 1,
      system_name: 'NovaFlow',
      server_address: config.publicBaseUrl,
      email_verification: false,
      self_use_mode_enabled: false,
      default_use_auto_group: false,
    },
  }
}

export function userSelf(db, user) {
  const current = wallet(db, user.id)
  return {
    success: true,
    message: '',
    data: {
      id: Number(user.id),
      username: user.username,
      display_name: user.display_name || user.username,
      email: user.email || '',
      role: roleNumber(user.role),
      status: Number(user.status),
      quota: current.balance,
      used_quota: 0,
      request_count: 0,
      group: 'default',
      aff_code: '',
      aff_count: 0,
      aff_quota: 0,
      aff_history: 0,
      inviter_id: 0,
      created_at: Number(user.created_at || 0),
      last_login_at: user.last_login_at === null || user.last_login_at === undefined ? 0 : Number(user.last_login_at),
    },
  }
}

export function groups() {
  return {
    success: true,
    message: '',
    data: { default: { ratio: 1, desc: '积分制' } },
  }
}

export function models(db) {
  const rows = db.prepare('SELECT model FROM model_prices WHERE enabled = 1 ORDER BY model').all()
  return { success: true, message: '', data: rows.map(row => row.model) }
}

export function pricing(db) {
  const rows = db.prepare(`SELECT model, input_points_per_million, output_points_per_million,
    cache_read_points_per_million, cache_write_points_per_million FROM model_prices WHERE enabled = 1 ORDER BY model`).all()
  return {
    success: true,
    message: '',
    data: rows.map(row => ({
      model_name: row.model,
      supported_endpoint_types: ['openai'],
      enable_groups: ['default'],
      quota_type: 0,
      model_ratio: 1,
      completion_ratio: 1,
      model_price: 0,
      billing_mode: 'points',
      billing_expr: '',
      pricing_version: 'points-v1',
      input_points_per_million: Number(row.input_points_per_million),
      output_points_per_million: Number(row.output_points_per_million),
      cache_read_points_per_million: Number(row.cache_read_points_per_million),
      cache_write_points_per_million: Number(row.cache_write_points_per_million),
    })),
  }
}

export function grantResponse(db, grant) {
  const current = wallet(db, grant.user.id)
  return {
    success: true,
    message: '',
    data: {
      access_token: grant.accessToken,
      access_expires_at: grant.accessExpiresAt,
      token_type: 'Bearer',
      user: {
        id: Number(grant.user.id),
        username: grant.user.username,
        display_name: grant.user.display_name || grant.user.username,
        status: Number(grant.user.status),
        group: 'default',
        quota: current.balance,
        used_quota: 0,
      },
      session: {
        sid: grant.sid,
        expires_at: grant.refreshExpiresAt,
      },
    },
  }
}

export function topUpInfo(config) {
  const amounts = [...new Set(config.packages.map(item => Number(item.points)))].sort((a, b) => a - b)
  return {
    success: true,
    message: '',
    data: {
      amount_options: amounts,
      min_topup: amounts.length > 0 ? amounts[0] : 1,
      enable_online_topup: zpayEnabled(config),
      pay_methods: zpayEnabled(config) ? [{ type: 'alipay', name: '支付宝' }] : [],
    },
  }
}

export function amountQuote(config, amount) {
  const item = config.packages.find(pkg => Number(pkg.points) === Number(amount))
    ?? config.packages.find(pkg => Number(pkg.money) === Number(amount))
  if (item === undefined) return null
  return { message: 'success', data: String(item.points) }
}

export function payResponse(created) {
  return {
    message: 'success',
    data: { ...created.fields, out_trade_no: created.outTradeNo },
    url: created.payUrl,
  }
}

export function topUpSelf(db, userId, page, size) {
  return { success: true, message: '', data: { items: topUpItems(db, userId, page, size) } }
}
