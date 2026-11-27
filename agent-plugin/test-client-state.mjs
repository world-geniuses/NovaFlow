import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import nodeTest from 'node:test';

let passed = 0, total = 0;
const test = (name, work) => { total++; return nodeTest(name, async () => { await work(); passed++; }); };
process.on('beforeExit', () => console.log(`结果：${passed} 通过 / ${total - passed} 失败`));
const client = await readFile(new URL('./src/client/index.js', import.meta.url), 'utf8');
const context = vm.createContext({ window: { __ModuleLoader__: { load() {} } } });
vm.runInContext(client, context);
const member = (username = 'alice', permissions = ['view', 'members:write', 'keys:write']) => ({
  ok: true, enrolled: true, revoked: false, controlPlane: 'https://team.example', deviceId: 7,
  auth: { employee: username }, permissions,
});
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const fixture = () => {
  let self = member(), team = { ok: true, employees: [{ id: 1, username: 'alice' }] };
  const transport = { readStatus: async () => self, readTeam: async () => team, action: async () => ({ ok: true, result: {} }) };
  const state = context.createMemberTeamState(transport);
  return { state, transport, setSelf: (value) => { self = value; }, setTeam: (value) => { team = value; } };
};

test('switching Member with the same Permission immediately invalidates the team snapshot', async () => {
  const f = fixture();
  await f.state.refreshSelf(); await f.state.refreshTeam();
  assert.equal(f.state.getSnapshot().team.employees[0].username, 'alice');
  f.setSelf(member('bob'));
  await f.state.refreshSelf();
  assert.equal(f.state.getSnapshot().self.auth.employee, 'bob');
  assert.equal(f.state.getSnapshot().team.employees, undefined);
});

test('late team responses cannot restore data after Permission removal', async () => {
  const f = fixture(), pending = deferred();
  await f.state.refreshSelf();
  f.transport.readTeam = () => pending.promise;
  const read = f.state.refreshTeam();
  f.setSelf(member('alice', [])); await f.state.refreshSelf();
  pending.resolve({ ok: true, join: { keys: [{ token: 'old-secret' }] } }); await read;
  assert.equal(f.state.getSnapshot().team.join, undefined);
});

test('older refreshes cannot overwrite a newer successful team snapshot', async () => {
  const f = fixture(), older = deferred(), newer = deferred();
  await f.state.refreshSelf();
  f.transport.readTeam = () => older.promise; const first = f.state.refreshTeam();
  f.transport.readTeam = () => newer.promise; const second = f.state.refreshTeam();
  newer.resolve({ ok: true, employees: [{ username: 'new' }] }); await second;
  older.resolve({ ok: true, employees: [{ username: 'old' }] }); await first;
  assert.equal(f.state.getSnapshot().team.employees[0].username, 'new');
});

test('a successful write stays successful when team refresh fails', async () => {
  const f = fixture(); await f.state.refreshSelf(); await f.state.refreshTeam();
  f.transport.action = async () => ({ ok: true, result: { employee: { id: 1, quota_granted_usd: 5 } } });
  f.transport.readTeam = async () => { throw new Error('offline'); };
  const result = await f.state.execute({ action: 'grant-quota', employeeId: 1, usd: 5 }, '额度已发放');
  assert.equal(result.employee.quota_granted_usd, 5);
  assert.match(f.state.getSnapshot().msg.text, /成功.*刷新失败/);
  assert.equal(f.state.getSnapshot().team.employees[0].username, 'alice');
  assert.equal(f.state.getSnapshot().team.stale, true);
});

test('retry after Member creation succeeds only retries Join Key issuance', async () => {
  const f = fixture(), actions = []; await f.state.refreshSelf();
  let issuanceFails = true;
  f.transport.action = async (body) => {
    actions.push(body.action);
    if (body.action === 'create-employee') return { ok: true, result: { employee: { id: 42, username: 'new-member' } } };
    if (issuanceFails) return { ok: false, error: 'Gateway unavailable' };
    return { ok: true, result: { key: { id: 5, employee_id: 42, token: 'DFK1-test' } } };
  };
  const input = { username: 'new-member', policyId: 1, quotaUsd: 5 };
  await f.state.createMember(input);
  assert.equal(f.state.getSnapshot().creation.employee.id, 42);
  assert.equal(f.state.getSnapshot().creation.phase, 'key-failed');
  issuanceFails = false; await f.state.createMember(input);
  assert.deepEqual(actions, ['create-employee', 'create-gateway-key', 'create-gateway-key']);
  assert.equal(f.state.getSnapshot().issued.token, 'DFK1-test');
});

test('lost Join Key response recovers an existing active key without rotating it', async () => {
  const f = fixture(); await f.state.refreshSelf();
  f.transport.action = async () => {
    f.setTeam({ ok: true, join: { keys: [{ id: 8, employee_id: 42, token: 'recovered-key' }] } });
    throw new Error('response lost');
  };
  await f.state.issueKey({ id: 42, username: 'new-member' });
  assert.equal(f.state.getSnapshot().issued.token, 'recovered-key');
  assert.doesNotMatch(f.state.getSnapshot().msg.text, /待核实/);
});

test('Member without keys Permission can create a Member without an unauthorized issuance', async () => {
  const f = fixture(), actions = [];
  f.setSelf(member('alice', ['view', 'members:write'])); await f.state.refreshSelf();
  f.transport.action = async (body) => { actions.push(body.action); return { ok: true, result: { employee: { id: 42, username: 'new' } } }; };
  const result = await f.state.createMember({ username: 'new', policyId: 1 });
  assert.equal(result.employee.id, 42);
  assert.deepEqual(actions, ['create-employee']);
  assert.match(f.state.getSnapshot().msg.text, /管理员签发/);
});

test('an old Member write completion cannot start the second creation step or update the new Member', async () => {
  const f = fixture(), pending = deferred(), actions = [];
  await f.state.refreshSelf();
  f.transport.action = (body) => { actions.push(body.action); return pending.promise; };
  const creation = f.state.createMember({ username: 'new', policyId: 1 });
  f.setSelf(member('bob')); await f.state.refreshSelf();
  pending.resolve({ ok: true, result: { employee: { id: 42, username: 'new' } } });
  assert.equal(await creation, null);
  assert.deepEqual(actions, ['create-employee']);
  assert.equal(f.state.getSnapshot().creation, null);
  assert.equal(f.state.getSnapshot().msg, null);
  assert.equal(f.state.getSnapshot().busy, false);
});

test('a duplicate submission during creation does not create or grant quota again', async () => {
  const f = fixture(), pending = deferred(), actions = [];
  f.setSelf(member('alice', ['view', 'members:write'])); await f.state.refreshSelf();
  f.transport.action = (body) => { actions.push(body.action); return pending.promise; };
  const first = f.state.createMember({ username: 'new', quotaUsd: 5 });
  assert.equal(await f.state.createMember({ username: 'new', quotaUsd: 5 }), null);
  assert.equal(await f.state.execute({ action: 'grant-quota', employeeId: 1, usd: 5 }), null);
  pending.resolve({ ok: true, result: { employee: { id: 42, username: 'new' } } }); await first;
  assert.deepEqual(actions, ['create-employee']);
});

test('a Member row after lost creation response is not treated as confirmed provisioning', async () => {
  const f = fixture(), actions = []; await f.state.refreshSelf();
  f.transport.action = async (body) => {
    actions.push(body.action);
    f.setTeam({ ok: true, employees: [{ id: 42, username: 'new' }] });
    throw new Error('response lost');
  };
  await f.state.createMember({ username: ' NEW ', quotaUsd: 5 });
  assert.equal(f.state.getSnapshot().creation.phase, 'uncertain');
  assert.equal(f.state.getSnapshot().creation.employee.id, 42);
  await f.state.createMember({ username: 'new', quotaUsd: 5 });
  assert.deepEqual(actions, ['create-employee']);
  assert.equal(f.state.getSnapshot().issued, null);
  assert.match(f.state.getSnapshot().msg.text, /不能证明 Gateway/);
});

test('delivery survives same-context refresh, and can be dismissed without storing credentials', async () => {
  const f = fixture(); await f.state.refreshSelf();
  const key = { id: 8, employee_id: 42, token: 'issued-key' };
  f.setTeam({ ok: true, join: { keys: [key] } });
  f.transport.action = async () => ({ ok: true, result: { key } });
  await f.state.issueKey({ id: 42, username: 'new' });
  await f.state.refreshSelf(); await f.state.refreshTeam();
  assert.equal(f.state.getSnapshot().issued.token, 'issued-key');
  f.state.dismissIssued(); assert.equal(f.state.getSnapshot().issued, null);
});

test('Permission change clears credentials, progress, and any late write feedback', async () => {
  const f = fixture(); await f.state.refreshSelf();
  f.transport.action = async () => ({ ok: true, result: { key: { id: 8, employee_id: 42, token: 'issued-key' } } });
  await f.state.issueKey({ id: 42, username: 'new' });
  f.setSelf(member('alice', ['view', 'members:write'])); await f.state.refreshSelf();
  assert.equal(f.state.getSnapshot().issued, null);
  assert.equal(f.state.getSnapshot().msg, null);
});

test('a newer team snapshot invalidates delivery when a key is replaced or deactivated', async () => {
  const f = fixture(); await f.state.refreshSelf();
  const key = { id: 8, employee_id: 42, token: 'issued-key' };
  f.transport.action = async () => ({ ok: true, result: { key } });
  f.setTeam({ ok: true, join: { keys: [key] } });
  await f.state.issueKey({ id: 42, username: 'new' });
  f.setTeam({ ok: true, join: { keys: [{ ...key, revoked_at: 'today' }] } });
  await f.state.refreshTeam(); assert.equal(f.state.getSnapshot().issued, null);
});

test('inactive or pending keys are not recovered as usable credentials after a lost response', async () => {
  for (const flags of [{ revoked_at: 'today' }, { pending_action: 'reissue' }]) {
    const f = fixture(); await f.state.refreshSelf();
    f.setTeam({ ok: true, join: { keys: [{ id: 8, employee_id: 42, token: 'blocked-key', ...flags }] } });
    f.transport.action = async () => { throw new Error('response lost'); };
    await f.state.issueKey({ id: 42, username: 'new' });
    assert.equal(f.state.getSnapshot().issued, null);
    assert.match(f.state.getSnapshot().msg.text, flags.revoked_at ? /停用/ : /吊销未完成/);
  }
});

test('older status responses cannot restore an earlier Member', async () => {
  const f = fixture(), older = deferred(), newer = deferred();
  f.transport.readStatus = () => older.promise; const first = f.state.refreshSelf();
  f.transport.readStatus = () => newer.promise; const second = f.state.refreshSelf();
  newer.resolve(member('bob')); await second; older.resolve(member('alice')); await first;
  assert.equal(f.state.getSnapshot().self.auth.employee, 'bob');
});

test('panel disposal clears delivery and ignores in-flight responses', async () => {
  const f = fixture(), pending = deferred(); await f.state.refreshSelf();
  f.transport.action = async () => ({ ok: true, result: { key: { id: 8, employee_id: 42, token: 'issued-key' } } });
  await f.state.issueKey({ id: 42, username: 'new' });
  f.transport.readTeam = () => pending.promise; const read = f.state.refreshTeam();
  f.state.dispose();
  pending.resolve({ ok: true, join: { keys: [{ token: 'late-key' }] } }); await read;
  assert.equal(f.state.getSnapshot().issued, null);
  assert.equal(f.state.getSnapshot().team.join, undefined);
});

test('a newer revocation snapshot wins over a successful key issuance response', async () => {
  const f = fixture(); await f.state.refreshSelf();
  const key = { id: 8, employee_id: 42, token: 'revoked-key' };
  f.transport.action = async () => ({ ok: true, result: { key } });
  f.setTeam({ ok: true, join: { keys: [{ ...key, revoked_at: 'today' }] } });
  await f.state.issueKey({ id: 42, username: 'new' });
  assert.equal(f.state.getSnapshot().issued, null);
});

test('identity change between write resolution and caller continuation cannot restore old progress', async () => {
  for (const command of ['createMember', 'execute', 'issueKey']) {
    const f = fixture(), pending = deferred(); await f.state.refreshSelf();
    f.transport.action = () => pending.promise;
    const operation = command === 'createMember' ? f.state.createMember({ username: 'new' })
      : command === 'execute' ? f.state.execute({ action: 'grant-quota', employeeId: 1, usd: 5 }, 'old-success')
      : f.state.issueKey({ id: 42, username: 'new' });
    pending.resolve({ ok: true, result: { employee: { id: 42, username: 'new' }, key: { id: 8, token: 'old-key' } } });
    f.setSelf(member('bob'));
    await Promise.all([operation, f.state.refreshSelf()]);
    assert.equal(f.state.getSnapshot().creation, null);
    assert.equal(f.state.getSnapshot().msg, null);
    assert.equal(f.state.getSnapshot().issued, null);
  }
});

test('a failed refresh cannot revive a key already observed as revoked during issuance', async () => {
  const f = fixture(), response = deferred(); await f.state.refreshSelf();
  const key = { id: 8, employee_id: 42, token: 'revoked-key' };
  f.transport.action = () => response.promise;
  const issue = f.state.issueKey({ id: 42, username: 'new' });
  f.setTeam({ ok: true, join: { keys: [{ ...key, revoked_at: 'today' }] } }); await f.state.refreshTeam();
  f.transport.readTeam = async () => { throw new Error('offline'); };
  response.resolve({ ok: true, result: { key } }); await issue;
  assert.equal(f.state.getSnapshot().issued, null);
});

test('a host-wrapped write failure reads actual state and does not claim definitive failure', async () => {
  const f = fixture(); await f.state.refreshSelf(); await f.state.refreshTeam();
  f.transport.action = async () => {
    f.setTeam({ ok: true, employees: [{ id: 1, username: 'alice', quota_granted_usd: 5 }] });
    return { ok: false, error: 'fetch failed' };
  };
  await f.state.execute({ action: 'grant-quota', employeeId: 1, usd: 5 });
  assert.equal(f.state.getSnapshot().team.employees[0].quota_granted_usd, 5);
  assert.match(f.state.getSnapshot().msg.text, /待核实/);
});

test('pending issuance recovery reads lifecycle progress without repeating either creation step', async () => {
  const f = fixture(), actions = []; await f.state.refreshSelf();
  f.transport.action = async (body) => {
    actions.push(body.action);
    if (body.action === 'create-employee') return { ok: true, result: { employee: { id: 42, username: 'new' } } };
    f.setTeam({ ok: true, join: { keys: [{ id: 8, employee_id: 42, token: 'old-key', pending_action: 'reissue' }] } });
    throw new Error('response lost');
  };
  await f.state.createMember({ username: 'new' });
  assert.equal(f.state.getSnapshot().creation.phase, 'key-pending');
  await f.state.createMember({ username: 'new' });
  assert.deepEqual(actions, ['create-employee', 'create-gateway-key']);
  f.setTeam({ ok: true, join: { keys: [{ id: 9, employee_id: 42, token: 'ready-key' }] } });
  await f.state.createMember({ username: 'new' });
  assert.equal(f.state.getSnapshot().issued.token, 'ready-key');
  assert.deepEqual(actions, ['create-employee', 'create-gateway-key']);
});

test('confirmed key deactivation clears delivery even when the following read fails', async () => {
  const f = fixture(); await f.state.refreshSelf();
  const key = { id: 8, employee_id: 42, token: 'issued-key' };
  f.transport.action = async () => ({ ok: true, result: { key } });
  f.setTeam({ ok: true, join: { keys: [key] } }); await f.state.issueKey({ id: 42, username: 'new' });
  f.transport.action = async () => ({ ok: true, result: { pending: true, message: 'Gateway 吊销未完成' } });
  f.transport.readTeam = async () => { throw new Error('offline'); };
  await f.state.execute({ action: 'deactivate-gateway-key', id: 8 });
  assert.equal(f.state.getSnapshot().issued, null);
});

test('a partial snapshot cannot erase a known revocation and revive an old action token', async () => {
  const f = fixture(), response = deferred(); await f.state.refreshSelf();
  const key = { id: 8, employee_id: 42, token: 'revoked-key' };
  f.transport.action = () => response.promise;
  const issue = f.state.issueKey({ id: 42, username: 'new' });
  f.setTeam({ ok: true, join: { keys: [{ ...key, revoked_at: 'today' }] } }); await f.state.refreshTeam();
  f.setTeam({ ok: true, join: null });
  response.resolve({ ok: true, result: { key } }); await issue;
  assert.equal(f.state.getSnapshot().issued, null);
});

test('partial snapshots preserve known pending and deactivated creation recovery status', async () => {
  for (const flags of [{ pending_action: 'reissue' }, { revoked_at: 'today' }]) {
    const f = fixture(); await f.state.refreshSelf();
    f.transport.action = async (body) => {
      if (body.action === 'create-employee') return { ok: true, result: { employee: { id: 42, username: 'new' } } };
      f.setTeam({ ok: true, join: { keys: [{ id: 8, employee_id: 42, token: 'old-key', ...flags }] } });
      throw new Error('response lost');
    };
    await f.state.createMember({ username: 'new' });
    f.setTeam({ ok: true, join: null });
    await f.state.createMember({ username: 'new' });
    assert.match(f.state.getSnapshot().msg.text, flags.revoked_at ? /停用/ : /吊销未完成/);
    assert.equal(f.state.getSnapshot().issued, null);
  }
});
