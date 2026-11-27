/** Team summary panel for the NovaFlow account page. */
import type { TeamSummaryView } from './team.ts'

export interface TeamPanelActions {
  readonly refresh: () => void
  readonly invite: (email: string) => void
  readonly setLimit: (userId: number, limitPoints: number | null) => void
  readonly startPlan: () => void
  readonly startTopup: (amount: number) => void
}

/** Locale-owned copy the account page supplies; every visible string comes from here. */
export interface TeamCopy {
  readonly tab: string
  readonly emptyTitle: string
  readonly emptyMessage: string
  readonly startPlan: string
  readonly active: string
  readonly expired: string
  readonly balance: string
  readonly held: string
  readonly monthlyLimit: string
  readonly unlimited: string
  readonly monthlyUsed: string
  readonly expiresAt: string
  readonly topup: string
  readonly renew: string
  readonly invitePlaceholder: string
  readonly invite: string
  readonly members: string
  readonly memberUsed: string
  readonly saveLimit: string
  readonly teamId: string
  readonly inviteSent: string
  readonly limitSaved: string
  readonly owner: string
  readonly member: string
  readonly refresh: string
  readonly numberLocale: string
}

export interface TeamTopUpOption {
  readonly points: number
  readonly money: string
  readonly name: string
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatDate(value: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value * 1000))
}

function roleLabel(role: string, copy: TeamCopy): string {
  return role === 'owner' ? copy.owner : copy.member
}

export function renderTeamPanel(
  root: HTMLElement, team: TeamSummaryView | null, actions: TeamPanelActions,
  copy: TeamCopy, topupOptions: readonly TeamTopUpOption[] = [],
): void {
  root.replaceChildren()
  if (team === null) {
    const empty = el('div', 'team-empty')
    const start = el('button', 'hcx-button hcx-primary', copy.startPlan)
    start.type = 'button'
    start.addEventListener('click', actions.startPlan)
    empty.append(
      el('h3', 'team-title', copy.emptyTitle),
      el('p', 'hcx-note', copy.emptyMessage),
      start,
    )
    root.append(empty)
    return
  }

  const header = el('div', 'team-header')
  const title = el('div')
  title.append(
    el('h3', 'team-title', team.name),
    el('span', 'hcx-note', `${roleLabel(team.role, copy)} · ${team.status === 'active' ? copy.active : copy.expired}`),
  )
  const refresh = el('button', 'hcx-button hcx-outline hcx-small', copy.refresh)
  refresh.type = 'button'
  refresh.addEventListener('click', actions.refresh)
  header.append(title, refresh)
  root.append(header)

  const cards = el('div', 'team-cards')
  const balance = el('div', 'team-card')
  balance.append(
    el('span', 'hcx-note', copy.balance),
    el('strong', 'team-number', String(team.balance)),
    el('span', 'hcx-note', `${copy.held} ${team.held}`),
  )
  const limit = el('div', 'team-card')
  limit.append(
    el('span', 'hcx-note', copy.monthlyLimit),
    el('strong', 'team-number', team.monthlyLimitPoints === null ? copy.unlimited : String(team.monthlyLimitPoints)),
    el('span', 'hcx-note', `${copy.monthlyUsed} ${team.monthlyUsedPoints}`),
  )
  const expiry = el('div', 'team-card')
  expiry.append(el('span', 'hcx-note', copy.expiresAt), el('strong', 'team-number', formatDate(team.expiresAt, copy.numberLocale)))
  cards.append(balance, limit, expiry)
  root.append(cards)

  if (team.role === 'owner') {
    const actionsRow = el('div', 'team-actions')
    if (topupOptions.length > 0) {
      for (const option of topupOptions.slice(0, 6)) {
        const topup = el('button', 'hcx-button hcx-primary hcx-small', `${option.name} · ¥${option.money}`)
        topup.type = 'button'
        topup.addEventListener('click', () => actions.startTopup(option.points))
        actionsRow.append(topup)
      }
    } else {
      const topup = el('button', 'hcx-button hcx-primary hcx-small', copy.topup)
      topup.type = 'button'
      topup.disabled = true
      actionsRow.append(topup)
    }
    const renew = el('button', 'hcx-button hcx-outline hcx-small', copy.renew)
    renew.type = 'button'
    renew.addEventListener('click', actions.startPlan)
    actionsRow.append(renew)
    root.append(actionsRow)

    const inviteBox = el('div', 'team-invite')
    const email = el('input', 'hcx-input')
    email.type = 'email'
    email.placeholder = copy.invitePlaceholder
    const invite = el('button', 'hcx-button hcx-primary hcx-small', copy.invite)
    invite.type = 'button'
    invite.addEventListener('click', () => {
      const value = email.value.trim()
      if (value !== '') actions.invite(value)
    })
    inviteBox.append(email, invite)
    root.append(inviteBox)

    const list = el('div', 'team-members')
    list.append(el('h4', undefined, `${copy.members} ${team.members.length}`))
    for (const member of team.members) {
      const item = el('div', 'team-member')
      const info = el('div')
      info.append(
        el('strong', undefined, member.displayName || member.username),
        el('span', 'hcx-note', `${roleLabel(member.role, copy)} · ${copy.memberUsed} ${member.usedPoints}`),
      )
      const input = el('input', 'hcx-input team-limit')
      input.type = 'number'
      input.min = '0'
      input.value = member.limitPoints === null ? '' : String(member.limitPoints)
      input.placeholder = copy.unlimited
      const save = el('button', 'hcx-button hcx-outline hcx-small', copy.saveLimit)
      save.type = 'button'
      save.addEventListener('click', () => {
        actions.setLimit(member.userId, input.value.trim() === '' ? null : Number(input.value))
      })
      item.append(info, input, save)
      list.append(item)
    }
    root.append(list)
  }

  root.append(el('p', 'hcx-note', `${copy.teamId} ${team.id}`))
}
