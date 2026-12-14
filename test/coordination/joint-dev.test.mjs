import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from './fixtures.mjs';
import { acquireLease } from '../../lib/coordination/leases.mjs';
import { reworkLifecycleBatch } from '../../lib/coordination/rework.mjs';
import { setup, openWindow, acceptMember, ids, version, clock, root } from './joint-dev-fixture.mjs';

test('joint dev fails closed on a partial manifest and never changes production', async t => {
  const { cli, deploy, store } = await setup(t, { manifest: ids.slice(0, 1) });
  assert.equal((await cli(deploy, true)).code, 'JOINT_CANDIDATE_MISMATCH');
  assert.equal((await cli(deploy.with(2, 'prod'), true)).code, 'JOINT_DEV_ONLY');
  const snapshot = await store.readSnapshot();
  assert.ok(!snapshot.has('deployments/dev.json') && !snapshot.has('deployments/prod.json'));
});

test('joint scenario handoff supports accepting the first member and then the second', async t => {
  const fixture = await openWindow(t, true);
  await acceptMember(fixture, ids[0]);
  const remaining = (await fixture.store.readSnapshot()).readJson('freezes/dev.json');
  assert.equal(remaining.requirementId, ids[1]);
  assert.deepEqual(remaining.jointPending, [ids[1]]);
  await acceptMember(fixture, ids[1]);
  const snapshot = await fixture.store.readSnapshot();
  assert.ok(!snapshot.has('freezes/dev.json'));
  for (const id of ids) assert.equal(snapshot.readJson('requirements/' + id + '.json').lifecycle, 'test_passed');
});

test('one deploy and shared lint, independent evidence, atomic handoff, partial acceptance and rework', async t => {
  const fixture = await openWindow(t);
  const { store, cwd, lease, data, cli } = fixture;
  const id = ids[1];
  assert.equal((await cli(['freeze', 'unfreeze', 'dev', '--requirement', id, '--outcome', 'paused',
    '--reason', 'pause one pending member'], true)).code, 'JOINT_PAUSE_UNSUPPORTED');
  await acceptMember(fixture, id);
  const next = await store.readSnapshot();
  assert.deepEqual(next.readJson('freezes/dev.json').jointPending, [ids[0]]);
  assert.equal(next.readJson('requirements/I-003.json').lifecycle, 'test_passed');
  await assert.rejects(acquireLease({ ...lease, requirementId: id }));
  const batch = { schemaVersion: 1, batchId: 'BATCH-001', candidateId: data.candidateId,
    reason: 'Fixture reported an omission', instructionRef: 'user-message:fixture-feedback',
    items: [{ feedbackId: 'FB-001', kind: 'correction' }] };
  await reworkLifecycleBatch({ store, cwd, id: ids[0], batch, clock });
  const final = await store.readSnapshot();
  assert.equal(final.has('freezes/dev.json'), false);
  assert.equal(final.readJson('requirements/I-002.json').lifecycle, 'in_dev');
  assert.equal(final.readJson('requirements/I-003.json').lifecycle, 'test_passed');
  await acquireLease({ ...lease, requirementId: ids[0] });
});

test('a later failure preserves separate outcomes for each completed member', async t => {
  const { cli, deploy, cwd } = await setup(t, { fail: true });
  await cli(deploy);
  await cli(['test', 'joint', version], true);
  assert.deepEqual(ids.map(id => JSON.parse(readFileSync(join(cwd, root(id), 'TEST_EVIDENCE.json'))).outcome), ['passed', 'failed']);
});

test('an old snapshot cannot be registered on a newer train tip', async t => {
  const { cli, deploy, put, commit, store } = await setup(t);
  put('apps/web/app.ts', 'export const changed = true;');
  commit('test: train changed after deployment');
  assert.equal((await cli(deploy, true)).code, 'JOINT_CANDIDATE_MISMATCH');
  assert.equal((await store.readSnapshot()).has('deployments/dev.json'), false);
});

test('joint registration retires covered invalidated mixed identities for all members, never active ones', async t => {
  const { cli, deploy, store } = await setup(t);
  const mixedPath = id => 'environments/' + id + '/mixed-dev.json';
  const record = invalidated => store.update({ operation: 'fixture prior mixed dev', mutate(snapshot) {
    for (const id of ids) snapshot.writeJson(mixedPath(id), { mode: 'mixed-dev', requirementId: id, frontend: { app: 'web' },
      invalidated: id === ids[0] || invalidated, invalidatedAt: '2026-10-25T01:00:00Z' });
  } });
  await record(false);
  assert.equal((await cli(deploy, true)).code, 'JOINT_MEMBER_INVALID');
  const before = await store.readSnapshot();
  assert.ok(ids.every(id => before.has(mixedPath(id))) && !before.has('deployments/dev.json'));
  await record(true);
  const { retiredJointEnvironments } = (await cli(deploy)).data;
  const after = await store.readSnapshot();
  for (const id of ids) {
    assert.equal(after.has(mixedPath(id)), false);
    assert.equal(after.readJson(retiredJointEnvironments[id]).environment.requirementId, id);
  }
});

test('joint service coverage checks committed files, even when both members declare web', async t => {
  const { cli, deploy, store } = await setup(t, {
    changes: { 'apps/web/page.ts': 'changed', 'apps/api/order.ts': 'api', 'apps/admin/order.ts': 'admin' },
  });
  const mixed = 'environments/' + ids[0] + '/mixed-dev.json';
  await store.update({ operation: 'prior invalidated web', mutate(s) {
    s.writeJson(mixed, { mode: 'mixed-dev', requirementId: ids[0], frontend: { app: 'web' },
      invalidated: true, invalidatedAt: '2026-10-25T01:00:00Z' });
  } });
  const rejected = await cli(deploy, true);
  assert.equal(rejected.code, 'SERVICE_COVERAGE_MISMATCH');
  assert.deepEqual(rejected.data.services, ['admin', 'api']);
  const snapshot = await store.readSnapshot();
  assert.ok(snapshot.has(mixed) && !snapshot.has('deployments/dev.json'));
});

test('joint test and freeze recheck legacy records against the immutable train base', async t => {
  const { cli, deploy, store } = await setup(t, { changes: { 'apps/api/orders.ts': 'changed' } });
  const single = (await cli(deploy.slice(0, -1))).data.deployment;
  await store.update({ operation: 'legacy joint record missing api', mutate(s) {
    s.writeJson('deployments/dev.json', { ...single, joint: true, requirementIds: ids });
  } });
  for (const command of ['test', 'freeze']) {
    assert.equal((await cli([command, 'joint', version], true)).code, 'SERVICE_COVERAGE_MISMATCH');
  }
  assert.ok(!(await store.readSnapshot()).has('freezes/dev.json'));
});

test('joint record and resume reject earlier and ambiguous successful builds of the same commit', async t => {
  const { cli, deploy, store, cwd, put, path } = await setup(t);
  const recent = readFileSync(join(cwd, path), 'utf8');
  const first = recent.replace('02:00:00Z', '01:59:00Z').replace('e'.repeat(64), 'a'.repeat(64));
  put(path, first);
  const older = (await cli(deploy)).data.deployment;
  put(path, recent);
  const current = (await cli(deploy)).data.deployment;
  assert.equal(current.commit, older.commit);
  assert.notEqual(current.artifacts.web.imageId, older.artifacts.web.imageId);
  for (const stale of [first, first.replace('01:59:00Z', '02:00:00Z')]) {
    put(path, stale);
    assert.equal((await cli(deploy, true)).code, 'DEPLOYMENT_ORDER_CONFLICT');
    assert.equal((await cli(deploy.slice(0, -1), true)).code, 'DEPLOYMENT_ORDER_CONFLICT');
    assert.equal((await cli(deploy.with(1, 'resume'), true)).code, 'DEPLOYMENT_RESUME_CONFLICT');
  }
  assert.deepEqual((await store.readSnapshot()).readJson('deployments/dev.json'), current);
  put(path, recent);
  assert.equal((await cli(deploy)).data.changed, false);
  assert.equal((await cli(deploy.with(1, 'resume'))).data.changed, false);
  // An exact replay still has to recheck member eligibility after acceptance.
  await store.update({ operation: 'member accepted', mutate(snapshot) {
    const member = 'requirements/' + ids[1] + '.json';
    snapshot.writeJson(member, { ...snapshot.readJson(member), lifecycle: 'test_passed' });
  } });
  for (const action of ['record', 'resume']) {
    assert.equal((await cli(deploy.with(1, action), true)).code, 'JOINT_MEMBER_INVALID');
  }
  assert.deepEqual((await store.readSnapshot()).readJson('deployments/dev.json'), current);
});

test('one receipt cannot promote a single deployment to joint, even via resume', async t => {
  const { cli, deploy, store, cwd, put, path } = await setup(t);
  const original = readFileSync(join(cwd, path), 'utf8');
  put(path, original.replace('02:00:00Z', '01:59:00Z'));
  const single = (await cli(deploy.slice(0, -1))).data.deployment;
  await cli(['test', 'run', ids[0]]);
  for (const action of ['record', 'resume']) {
    assert.equal((await cli(deploy.with(1, action), true)).code, 'JOINT_REPLAY_REQUIRED');
  }
  assert.deepEqual((await store.readSnapshot()).readJson('deployments/dev.json'), single);
  put(path, original);
  const fresh = (await cli(deploy)).data.deployment;
  assert.notEqual(fresh.sourceSnapshot.sha256, single.sourceSnapshot.sha256);
  assert.deepEqual(fresh.requirementIds, ids);
  assert.equal((await cli(deploy.with(1, 'resume').slice(0, -1), true)).code, 'JOINT_REPLAY_REQUIRED');
});

test('same-second dev ordering allows only a forward single-member record, never joint or resume', async t => {
  const { cli, deploy, cwd, path, put, commit, store } = await setup(t);
  const single = deploy.slice(0, -1);
  const initial = readFileSync(join(cwd, path), 'utf8');
  const first = (await cli(single)).data.deployment;
  put(root(ids[0]) + '/notes.md', 'projection');
  commit('test: next commit in same tick');
  const next = initial.replace(first.commit, runGit(cwd, ['rev-parse', 'HEAD']));
  put(path, next);
  assert.equal((await cli(deploy, true)).code, 'DEPLOYMENT_ORDER_CONFLICT');
  assert.equal((await cli(single.with(1, 'resume'), true)).code, 'DEPLOYMENT_RESUME_CONFLICT');
  const current = (await cli(single)).data.deployment;
  assert.notEqual(current.commit, first.commit);
  put(path, initial);
  assert.equal((await cli(single, true)).code, 'DEPLOYMENT_ORDER_CONFLICT');
  put(path, next.replace('e'.repeat(64), 'b'.repeat(64)));
  assert.equal((await cli(single, true)).code, 'DEPLOYMENT_ORDER_CONFLICT');
  assert.deepEqual((await store.readSnapshot()).readJson('deployments/dev.json'), current);
});
