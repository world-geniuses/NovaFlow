/** NovaFlow team account API. The native shell owns the access token. */
export interface TeamAccess {
  readonly accessToken: string
}

export interface TeamMemberView {
  readonly userId: number
  readonly username: string
  readonly displayName: string
  readonly role: string
  readonly limitPoints: number | null
  readonly usedPoints: number
}

export interface TeamSummaryView {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly expiresAt: number
  readonly role: string
  readonly balance: number
  readonly held: number
  readonly monthlyLimitPoints: number | null
  readonly monthlyUsedPoints: number
  readonly members: readonly TeamMemberView[]
}

export interface TeamTopUpPackage {
  readonly points: number
  readonly money: string
  readonly name: string
  readonly days: number
}

export interface TeamTopUpInfo {
  readonly packages: readonly TeamTopUpPackage[]
  readonly payMethods: readonly { type: string; name: string }[]
}

export type TeamOrderState = 'paid' | 'pending' | 'failed'

async function call(
  origin: string, access: TeamAccess, path: string, signal: AbortSignal,
  init: { method?: string; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const request: RequestInit = {
    method: init.method ?? 'GET',
    signal,
    headers: {
      authorization: `Bearer ${access.accessToken}`,
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }
  const response = await fetch(`${origin}${path}`, request)
  const text = await response.text()
  let value: Record<string, unknown>
  try { value = text === '' ? {} : JSON.parse(text) as Record<string, unknown> } catch {
    throw new Error('team: invalid response')
  }
  if (!response.ok || value.ok === false) {
    throw new Error(typeof value.error === 'string' ? value.error : 'team: request failed')
  }
  return value
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function num(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function nullableNum(value: unknown): number | null {
  return value === null || value === undefined ? null : num(value)
}

export function readTeam(origin: string, access: TeamAccess, signal: AbortSignal): Promise<Record<string, unknown>> {
  return call(origin, access, '/api/team', signal)
}

/** Read the team summary; resolves null when the account belongs to no team. */
export async function readTeamSummary(origin: string, access: TeamAccess, signal: AbortSignal): Promise<TeamSummaryView | null> {
  let value: Record<string, unknown>
  try {
    value = await readTeam(origin, access, signal)
  } catch (error) {
    if (error instanceof Error && error.message === 'not_in_team') return null
    throw error
  }
  const team = objectValue(value.team)
  if (team === undefined) return null
  const wallet = objectValue(value.wallet)
  const members = Array.isArray(value.members) ? value.members : []
  return {
    id: num(team.id),
    name: str(team.name),
    status: str(team.status),
    expiresAt: num(team.expires_at),
    role: str(team.role),
    balance: num(wallet?.balance),
    held: num(wallet?.held),
    monthlyLimitPoints: nullableNum(team.monthly_limit_points),
    monthlyUsedPoints: num(team.monthly_used_points),
    members: members.map((member) => {
      const row = objectValue(member) ?? {}
      return {
        userId: num(row.user_id),
        username: str(row.username),
        displayName: str(row.display_name),
        role: str(row.role),
        limitPoints: nullableNum(row.monthly_limit_points),
        usedPoints: num(row.monthly_used_points),
      }
    }),
  }
}

export function readTeamInvitations(origin: string, access: TeamAccess, signal: AbortSignal): Promise<Record<string, unknown>> {
  return call(origin, access, '/api/team/invitations', signal)
}

export function inviteTeamMember(
  origin: string, access: TeamAccess, email: string, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  return call(origin, access, '/api/team/invitations', signal, { method: 'POST', body: { email } })
}

export function setTeamMemberLimit(
  origin: string, access: TeamAccess, userId: number, limitPoints: number | null, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  return call(origin, access, `/api/team/members/${userId}/limit`, signal, {
    method: 'POST', body: { limit_points: limitPoints },
  })
}

export function startTeamPlan(
  origin: string, access: TeamAccess, paymentMethod: string, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  return call(origin, access, '/api/team/plan', signal, { method: 'POST', body: { payment_method: paymentMethod } })
}

export function startTeamTopup(
  origin: string, access: TeamAccess, amount: number, paymentMethod: string, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  return call(origin, access, '/api/team/topup', signal, {
    method: 'POST', body: { amount, payment_method: paymentMethod },
  })
}

/** Team point packages and payment methods; only the team owner may read this. */
export async function readTeamTopUpInfo(origin: string, access: TeamAccess, signal: AbortSignal): Promise<TeamTopUpInfo> {
  const value = await call(origin, access, '/api/team/topup/info', signal)
  const packages = Array.isArray(value.packages) ? value.packages.map((item) => {
    const row = objectValue(item) ?? {}
    return { points: num(row.points), money: str(row.money), name: str(row.name), days: num(row.days) }
  }).filter(item => item.points > 0) : []
  const payMethods = Array.isArray(value.pay_methods) ? value.pay_methods.map((item) => {
    const row = objectValue(item) ?? {}
    return { type: str(row.type), name: str(row.name) }
  }).filter(item => item.type !== '') : []
  return { packages, payMethods }
}

/** Poll one order's state through the account's order history; unknown orders report pending. */
export async function readTeamOrderState(
  origin: string, access: TeamAccess, tradeNo: string, signal: AbortSignal,
): Promise<TeamOrderState> {
  const value = await call(origin, access, '/api/user/topup/self?p=1&size=20', signal)
  const data = objectValue(value.data)
  const items = Array.isArray(data?.items) ? data.items : []
  for (const item of items) {
    const row = objectValue(item)
    if (row?.trade_no !== tradeNo) continue
    const status = str(row.status)
    return status === 'success' ? 'paid' : status === 'pending' ? 'pending' : 'failed'
  }
  return 'pending'
}

export function acceptTeamInvitation(
  origin: string, access: TeamAccess, token: string, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  return call(origin, access, '/api/team/accept', signal, { method: 'POST', body: { token } })
}
