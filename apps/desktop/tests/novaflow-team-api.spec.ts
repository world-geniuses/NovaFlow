import { afterEach, describe, expect, it, vi } from 'vitest'
import { readTeamOrderState, readTeamSummary, readTeamTopUpInfo } from '../src/novaflow/team.ts'

const ORIGIN = 'https://api.novaflow.test'
const access = { accessToken: 'session-token' }
const signal = () => new AbortController().signal

function route(routes: Record<string, unknown>): { calls: string[] } {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const path = new URL(url).pathname
    calls.push(path)
    const payload = routes[path]
    if (payload === undefined) return Response.json({ ok: false, error: 'unexpected' }, { status: 404 })
    const status = typeof payload === 'object' && payload !== null && 'ok' in payload && payload.ok === false ? 404 : 200
    return Response.json(payload, { status })
  }))
  return { calls }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('team account API', () => {
  it('projects the team summary and member rows', async () => {
    const { calls } = route({ '/api/team': { ok: true,
      team: { id: 7, name: 'Acme', status: 'active', expires_at: 1_800_000_000, role: 'owner',
        monthly_limit_points: null, monthly_used_points: 0 },
      wallet: { balance: 4200, held: 10, available: 4190, updatedAt: 1 },
      members: [{ user_id: 11, username: 'alice', display_name: 'Alice', role: 'member',
        monthly_limit_points: 1000, monthly_used_points: 250 }],
    } })
    await expect(readTeamSummary(ORIGIN, access, signal())).resolves.toEqual({
      id: 7, name: 'Acme', status: 'active', expiresAt: 1_800_000_000, role: 'owner',
      balance: 4200, held: 10, monthlyLimitPoints: null, monthlyUsedPoints: 0,
      members: [{ userId: 11, username: 'alice', displayName: 'Alice', role: 'member', limitPoints: 1000, usedPoints: 250 }],
    })
    expect(calls).toEqual(['/api/team'])
  })

  it('treats an account outside a team as an empty team state', async () => {
    route({ '/api/team': { ok: false, error: 'not_in_team' } })
    await expect(readTeamSummary(ORIGIN, access, signal())).resolves.toBeNull()
  })

  it('reads team top-up packages and payment methods', async () => {
    route({ '/api/team/topup/info': { ok: true,
      packages: [{ points: 1500, money: '39.90', name: '1500 points', days: 30 }, { points: 0, money: '0', name: '', days: 0 }],
      pay_methods: [{ type: 'alipay', name: '支付宝' }],
    } })
    await expect(readTeamTopUpInfo(ORIGIN, access, signal())).resolves.toEqual({
      packages: [{ points: 1500, money: '39.90', name: '1500 points', days: 30 }],
      payMethods: [{ type: 'alipay', name: '支付宝' }],
    })
  })

  it('reads team order state from the account order history', async () => {
    for (const [status, expected] of [['success', 'paid'], ['pending', 'pending'], ['failed', 'failed']] as const) {
      route({ '/api/user/topup/self': { success: true, data: { items: [{ trade_no: 'NFT1', status }] } } })
      await expect(readTeamOrderState(ORIGIN, access, 'NFT1', signal())).resolves.toBe(expected)
    }
    route({ '/api/user/topup/self': { success: true, data: { items: [] } } })
    await expect(readTeamOrderState(ORIGIN, access, 'NFT2', signal())).resolves.toBe('pending')
  })
})
