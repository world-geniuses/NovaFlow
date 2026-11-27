/** Locale-owned text for the native NovaFlow account page. */
/** Localized account page copy. */
export interface NovaFlowAccountCopy {
  title: string
  signIn: string
  signInSite: string
  waitingSite: string
  siteGroupHint: string
  cancel: string
  signOut: string
  switchTitle: string
  switchMessage: string
  switchContinue: string
  switchCancel: string
  refresh: string
  /** Head status while signed in. */
  signedIn: string
  /** Head status while the browser authorization is pending. */
  signingIn: string
  signedOut: string
  waiting: string
  group: string
  models: string
  unavailable: string
  failed: string
  privacy: string
  secureStorage: string
  selectGroup: string
  groupSwitchNote: string
  groupFixed: string
  groupUnavailable: string
  ratio: string
  remoteRevokeFailed: string
  wallet: string
  /** Wallet label when the site's quota display settings are unknown and raw quota is shown. */
  walletQuota: string
  /** Locale for formatting amounts. */
  numberLocale: string
  accountUsage: string
  quotaUnavailable: string
  usagePage: string
  devicePage: string
  /** Native warning shown when the account balance cannot fund a model request. */
  quotaTitle: string
  quotaMessage: string
  /** Label above the formatted wallet balance in the balance dialog. */
  quotaBalance: string
  quotaDetail: string
  quotaRecharge: string
  quotaLater: string
  /** Account-page action that opens the native top-up dialog. */
  topupAction: string
  topupTitle: string
  topupAmountLabel: string
  topupPay: string
  topupPaying: string
  topupWaiting: string
  topupSuccess: string
  topupFailed: string
  topupClose: string
  topupFinish: string
  topupNoMethod: string
  /** Hint naming the site's exchange rate; `{rate}` is formatted by the caller. */
  topupExchangeHint: string
  deviceUsage: string
  deviceLimit: string
  deviceUnlimited: string
  server: string
  serverSave: string
  serverHint: string
  insecureServer: string
  invalidServer: string
  customServer: string
  changeServer: string
  useDefaultServer: string
  denied: string
  refreshing: string
  updatedAt: string
  staleWallet: string
  refreshWallet: string
  retryCatalog: string
  retryRestore: string
  networkError: string
  sessionExpired: string
  catalogFailed: string
  walletFailed: string
  accountRefreshFailed: string
  /** Title of the card that selects the group and the Auto order. */
  groupsTitle: string
  /** Drop unsaved group and order edits. */
  discard: string
  switchGroup: string
  switchingGroup: string
  groupSelected: string
  candidateGroup: string
  /** Label of the automatic option in the group menu. */
  autoOption: string
  autoFollowSite: (count: number) => string
  autoCustom: (count: number, max: number) => string
  autoRestore: string
  /** Shown while unchecked groups cannot be added. */
  autoLimitReached: (max: number) => string
  /** Shown while following a global order longer than a custom order may be. */
  autoKeepFirst: (max: number) => string
  autoOverLimit: (max: number) => string
  autoEmpty: string
  autoNoDefault: string
  autoRetry: string
  autoBilling: string
  routeOrder: string
  autoNoRoute: string
  moveUp: string
  moveDown: string
  saveRouting: string
  routingSaved: string
  /** Team tab and panel copy. */
  teamTab: string
  teamEmptyTitle: string
  teamEmptyMessage: string
  teamStartPlan: string
  teamActive: string
  teamExpired: string
  teamBalance: string
  teamHeld: string
  teamMonthlyLimit: string
  teamUnlimited: string
  teamMonthlyUsed: string
  teamExpiresAt: string
  teamTopup: string
  teamRenew: string
  teamInvitePlaceholder: string
  teamInvite: string
  teamMembers: string
  teamMemberUsed: string
  teamSaveLimit: string
  teamIdLabel: string
  teamInviteSent: string
  teamLimitSaved: string
  teamRoleOwner: string
  teamRoleMember: string
  /** Confirmation after a team plan or top-up order is paid. */
  teamPaid: string
}

/**
 * Resolve the native account dictionary; unrecognized languages use English.
 * @param language - desktop UI language.
 * @returns the complete localized dictionary.
 */
export function novaFlowAccountCopy(language: string): NovaFlowAccountCopy {
  return language.toLowerCase().startsWith('zh') ? {
    switchTitle: '切换账号', switchMessage: '当前工作区仍有运行中或已安排的任务。继续将停止这些任务并关闭当前工作区。', switchContinue: '停止任务并继续', switchCancel: '保留当前账号',
    signInSite: '登录并使用模型', waitingSite: '请在登录窗口完成账号验证…', siteGroupHint: '登录后自动加载当前账号可用的模型。',
    devicePage: '安全与设备', usagePage: '用量记录',
    quotaTitle: '余额不足', quotaMessage: '当前账号余额不足以继续调用模型。', quotaBalance: '当前余额',
    quotaDetail: '充值后即可继续对话，已生成的内容和运行中的任务不会丢失。',
    quotaRecharge: '去充值', quotaLater: '稍后再说',
    topupAction: '充值', topupTitle: '充值', topupAmountLabel: '选择金额',
    topupPay: '去支付', topupPaying: '正在创建订单…', topupWaiting: '请在付款窗口扫码完成支付，成功后余额会自动更新。',
    topupSuccess: '充值成功，余额已更新。', topupFailed: '充值未完成，请重试。', topupClose: '关闭', topupFinish: '完成',
    topupNoMethod: '站点暂未开放在线充值，请到网页后台充值。',
    topupExchangeHint: '金额按美元额度计，1 美元 = ¥{rate}',
    wallet: '钱包剩余', walletQuota: '钱包剩余（额度）', numberLocale: 'zh-CN', accountUsage: '账号累计用量', quotaUnavailable: '暂不可用',
    title: 'NovaFlow 账号', signIn: '在浏览器中登录', cancel: '取消登录', signOut: '退出登录', refresh: '刷新账号', signedIn: '已登录', signingIn: '正在登录…',
    signedOut: '尚未登录', waiting: '请在系统浏览器中完成授权…', group: '分组', models: '可用模型', unavailable: '暂不可用',
    failed: '操作未完成，请重试', privacy: '发送给模型的内容会经过 NovaFlow 并可能发送给模型供应商。本机文件不会自动全部上传。',
    secureStorage: '无法读取已保存的账号凭据，原数据已保留。请检查系统钥匙串访问权限；若问题出现在升级后，请联系维护者检查加密标识兼容。', selectGroup: '登录时在网页中选择账号允许的分组。',
    refreshing: '正在刷新…', updatedAt: '上次成功更新', staleWallet: '刷新失败，显示上次数据。', refreshWallet: '刷新余额',
    retryCatalog: '刷新可用分组与模型', retryRestore: '重试恢复登录', networkError: '网络连接失败或服务器暂不可用，请稍后重试。',
    sessionExpired: '登录已失效，请重新在浏览器中登录。', catalogFailed: '分组与模型目录读取失败。', walletFailed: '余额读取失败。',
    accountRefreshFailed: '账号能力刷新失败。', groupsTitle: '分组与路由', discard: '放弃更改', switchGroup: '切换分组', switchingGroup: '正在切换至', groupSelected: '已切换至', candidateGroup: '待切换分组',
    groupSwitchNote: '选择分组查看倍率和说明，再点击“切换分组”确认。之后的请求按新分组的倍率计费。',
    groupFixed: '当前服务器不支持在客户端切换分组。要换分组，请退出后重新登录，并在网页中选择。',
    groupUnavailable: '该分组已不可用，仍使用原来的分组。', ratio: '倍率',
    remoteRevokeFailed: '本机已退出，远端撤销尚未确认，该设备的远端权限可能仍然有效，可前往“安全与设备”撤销。',
    deviceUsage: '本设备已用', deviceLimit: '本设备上限', deviceUnlimited: '不限',
    server: '服务器', serverSave: '切换', serverHint: '填写 New API 站点地址，例如你的测试站，不要带 /v1 等路径。',
    insecureServer: '这是 HTTP 地址，登录凭证和对话内容会明文传输，只适合本机或内网测试。',
    invalidServer: '服务器地址无效。请填写以 http:// 或 https:// 开头、不带路径的站点地址。',
    denied: '你在浏览器中拒绝了授权。', customServer: '使用自定义服务器', changeServer: '修改', useDefaultServer: '恢复官方服务',
    autoOption: 'auto（自动选择分组）', autoFollowSite: count => `正在使用完整全局 Auto 顺序（${count} 个分组）`,
    autoCustom: (count, max) => `已选择 ${count} / ${max} 个分组`, autoRestore: '恢复全局 Auto', autoLimitReached: max => `已达到 ${max} 个分组上限`,
    autoKeepFirst: max => `改为自定义顺序时，最多保留前 ${max} 个分组。`, autoOverLimit: max => `超过了 ${max} 个分组上限，请取消多余的分组。`,
    autoEmpty: '请至少选择一个 Auto 分组，或恢复全局 Auto。', autoNoDefault: '全局 Auto 顺序中当前没有可用分组，请勾选要使用的分组。',
    autoRetry: '请求失败时换下一个分组重试', autoBilling: '按实际使用的分组倍率计费', routeOrder: '当前顺序',
    autoNoRoute: '顺序中的分组目前都不可用，请求会失败。请换一个分组或重新设置顺序。',
    moveUp: '上移', moveDown: '下移', saveRouting: '保存设置', routingSaved: '已保存分组设置',
    teamTab: '团队', teamEmptyTitle: '团队版', teamEmptyMessage: '开通团队版 1999/年，可邀请 100 名成员，共享团队积分池。',
    teamStartPlan: '开通团队版', teamActive: '有效', teamExpired: '已到期', teamBalance: '团队积分', teamHeld: '冻结',
    teamMonthlyLimit: '我的月限额', teamUnlimited: '不限', teamMonthlyUsed: '本月已用', teamExpiresAt: '团队到期',
    teamTopup: '团队积分充值', teamRenew: '续费团队版', teamInvitePlaceholder: '成员邮箱', teamInvite: '发送邀请',
    teamMembers: '成员', teamMemberUsed: '已用', teamSaveLimit: '保存限额', teamIdLabel: '团队 ID',
    teamInviteSent: '邀请已发送', teamLimitSaved: '限额已更新', teamRoleOwner: '管理员', teamRoleMember: '成员',
    teamPaid: '支付成功，团队积分已更新。',
  } : {
    switchTitle: 'Switch account', switchMessage: 'This workspace has running or scheduled tasks. Continuing will stop them and close this workspace.', switchContinue: 'Stop tasks and continue', switchCancel: 'Keep current account',
    signInSite: 'Sign in and use models', waitingSite: 'Complete account verification in the sign-in window…', siteGroupHint: 'Signing in loads the models available to your account.',
    devicePage: 'Security & devices', usagePage: 'Usage',
    quotaTitle: 'Insufficient balance', quotaMessage: 'Your account balance cannot fund further model requests.', quotaBalance: 'Balance',
    quotaDetail: 'Top up to continue; existing messages and running tasks are kept.',
    quotaRecharge: 'Top up', quotaLater: 'Later',
    topupAction: 'Top up', topupTitle: 'Top up', topupAmountLabel: 'Amount',
    topupPay: 'Pay', topupPaying: 'Creating the order…', topupWaiting: 'Scan the code in the payment window; the balance updates when payment completes.',
    topupSuccess: 'Top-up complete; the balance is updated.', topupFailed: 'Top-up did not complete. Please retry.', topupClose: 'Close', topupFinish: 'Done',
    topupNoMethod: 'The site does not offer online top-up; use the web console.',
    topupExchangeHint: 'Amounts are USD credit; $1 = ¥{rate}',
    wallet: 'Wallet balance', walletQuota: 'Wallet balance (quota)', numberLocale: 'en-US', accountUsage: 'Account usage', quotaUnavailable: 'Unavailable',
    title: 'NovaFlow account', signIn: 'Sign in using browser', cancel: 'Cancel sign-in', signOut: 'Sign out', refresh: 'Refresh account', signedIn: 'Signed in', signingIn: 'Signing in…',
    signedOut: 'Not signed in', waiting: 'Finish authorization in your browser…', group: 'Group', models: 'Available models',
    unavailable: 'Unavailable', failed: 'The operation did not complete. Please retry.',
    privacy: 'Model context is sent through NovaFlow and may reach the model provider. Your entire workspace is not uploaded automatically.',
    secureStorage: 'Saved account credentials could not be read and have been preserved. Check system keyring access; if this started after an update, ask your maintainer to check encryption identity compatibility.',
    selectGroup: 'Choose an account-allowed group on the authorization page.',
    refreshing: 'Refreshing…', updatedAt: 'Last updated', staleWallet: 'Refresh failed; showing the last successful data.', refreshWallet: 'Refresh balance',
    retryCatalog: 'Refresh groups and models', retryRestore: 'Retry restoring sign-in', networkError: 'The network or server is unavailable. Please retry later.',
    sessionExpired: 'Your sign-in has expired. Sign in again using your browser.', catalogFailed: 'Could not read groups and models.', walletFailed: 'Could not read the balance.',
    accountRefreshFailed: 'Could not refresh account capabilities.', groupsTitle: 'Groups and routing', discard: 'Discard changes', switchGroup: 'Switch group', switchingGroup: 'Switching to', groupSelected: 'Switched to', candidateGroup: 'Selected group',
    groupSwitchNote: 'Select a group to preview its rate and description, then confirm with Switch group. Later requests are charged at the new group\'s rate.',
    groupFixed: 'This server does not support switching groups in the app. To change groups, sign out, sign in again and choose one on the web page.',
    groupUnavailable: 'That group is no longer available. The current group is still in use.', ratio: 'ratio',
    remoteRevokeFailed: 'Signed out locally. Remote revocation was not confirmed; remote access may remain active. Use Security / devices to revoke it.',
    deviceUsage: 'This device used', deviceLimit: 'Device limit', deviceUnlimited: 'None',
    server: 'Server', serverSave: 'Switch', serverHint: 'Enter a New API site address, such as your test server, without a path like /v1.',
    insecureServer: 'This is an HTTP address. Credentials and conversations travel unencrypted; use it only for local or private-network testing.',
    invalidServer: 'Invalid server address. Enter a site address starting with http:// or https://, without a path.',
    denied: 'You denied the authorization in the browser.', customServer: 'Use a custom server', changeServer: 'Change', useDefaultServer: 'Use NovaFlow service',
    autoOption: 'auto (automatic routing)', autoFollowSite: count => `Using the complete global Auto order (${count} groups)`,
    autoCustom: (count, max) => `${count} / ${max} groups selected`, autoRestore: 'Restore global Auto', autoLimitReached: max => `Maximum ${max} groups selected`,
    autoKeepFirst: max => `A custom order keeps at most the first ${max} groups.`,
    autoOverLimit: max => `More than ${max} groups are selected. Clear the extra groups.`,
    autoEmpty: 'Select at least one Auto group or restore global Auto.',
    autoNoDefault: 'No group in the global Auto order is available now. Select the groups to use.',
    autoRetry: 'Retry with the next group when a request fails', autoBilling: 'charged at the rate of the group that serves each request', routeOrder: 'Current order',
    autoNoRoute: 'No group in the order is available now, so requests will fail. Choose another group or order.',
    moveUp: 'Move up', moveDown: 'Move down', saveRouting: 'Save', routingSaved: 'Group settings saved',
    teamTab: 'Team', teamEmptyTitle: 'Team plan', teamEmptyMessage: 'Unlock the team plan for ¥1999/year: invite up to 100 members and share one points pool.',
    teamStartPlan: 'Start team plan', teamActive: 'Active', teamExpired: 'Expired', teamBalance: 'Team points', teamHeld: 'Held',
    teamMonthlyLimit: 'My monthly limit', teamUnlimited: 'Unlimited', teamMonthlyUsed: 'Used this month', teamExpiresAt: 'Team expires',
    teamTopup: 'Top up team points', teamRenew: 'Renew team plan', teamInvitePlaceholder: 'Member email', teamInvite: 'Send invite',
    teamMembers: 'Members', teamMemberUsed: 'Used', teamSaveLimit: 'Save limit', teamIdLabel: 'Team ID',
    teamInviteSent: 'Invitation sent', teamLimitSaved: 'Limit updated', teamRoleOwner: 'Owner', teamRoleMember: 'Member',
    teamPaid: 'Payment complete; team points updated.',
  }
}
