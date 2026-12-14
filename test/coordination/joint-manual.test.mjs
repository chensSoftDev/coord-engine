import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireLease, renewLease } from '../../lib/coordination/leases.mjs';
import { enterJointFreeze } from '../../lib/coordination/freezes.mjs';
import { reworkLifecycleBatch } from '../../lib/coordination/rework.mjs';
import { resolveAcceptanceFact } from '../../lib/coordination/ui-acceptance.mjs';
import { humanAcceptanceReadiness } from '../../lib/coordination/workflow-policy.mjs';
import { runGit } from './fixtures.mjs';
import { setup, acceptMember, ids, clock, root, hash, selfCheck, version, branch } from './joint-dev-fixture.mjs';

const [a, b] = ids;
const freeze = ['freeze', 'joint', version];
const gate = ['gate', 'preflight', '--head', 'HEAD', '--base', 'origin/main'];
const decision = (id, outcome) => ['freeze', 'unfreeze', 'dev', '--requirement', id, '--outcome', outcome, '--reason', 'Fixture user decision'];
const accept = id => [...decision(id, 'accepted'), '--authorized-by', 'fixture', '--instruction-ref', 'user-message:accept-' + id];
const auto = id => ['release-approval', 'record', id, '--authorized-by', 'fixture', '--instruction-ref', 'user-message:auto-' + id];

async function verified(t, backendIds) {
  const f = await setup(t, { backendIds, scenarios: true });
  const { cli, lease, deploy, review, commit } = f;
  await cli(deploy);
  await cli(['test', 'joint', version]);
  for (const id of ids) if (!backendIds.includes(id)) selfCheck(f, id);
  commit('test: record current member reports');
  await renewLease(lease);
  for (const id of ids) await review(id);
  assert.equal((await cli(freeze, true)).code, 'JOINT_NON_UI_PENDING');
  for (const id of backendIds) {
    await cli(['lifecycle', 'next', id, '--dry-run']);
    await cli(['lifecycle', 'next', id]);
    await renewLease(lease);
  }
  return f;
}

test('joint Web + API requires the API decision before Ready and preserves it after merge', async t => {
  const f = await verified(t, [b]);
  const { cli, store, cwd, lease } = f;
  const command = 'pnpm coord freeze joint ' + version + ' --json';
  assert.equal((await cli(['what-next', b])).data.next.command, command);
  assert.equal((await cli(['plan', b])).data.steps[0].command, command);
  const { data } = await cli(freeze);
  assert.deepEqual(data.ids, ids);
  const snapshot = await store.readSnapshot();
  assert.equal(snapshot.readJson('requirements/' + b + '.json').lifecycle, 'test_passed');
  await acceptMember({ ...f, snapshot, data }, a);
  const next = (await cli(['what-next', b])).data.next;
  assert.match(next.command, /unfreeze dev --requirement I-003 --outcome accepted/);
  assert.equal(next.requiresHumanDecision, true);
  await assert.rejects(acquireLease({ ...lease, requirementId: b }), { code: 'FREEZE_ACTIVE' });
  assert.equal((await cli(decision(b, 'accepted'), true)).code, 'FREEZE_ACCEPTANCE_AUTHORIZATION_REQUIRED');
  const blocked = await cli(gate, true);
  assert.deepEqual(blocked.data.failures.map(e => e.code), ['HUMAN_ACCEPTANCE_REQUIRED']);
  const before = runGit(cwd, ['rev-parse', 'HEAD']);
  const result = await cli(accept(b));
  assert.equal(result.data.windowState, 'accepted');
  assert.equal(result.data.releasedEnvironment, true);
  assert.deepEqual(result.data.jointPending, []);
  assert.equal(result.data.acceptance.uiEvidenceSha256, undefined);
  assert.equal((await cli(accept(b))).data.reused, true);
  assert.equal(runGit(cwd, ['rev-parse', 'HEAD']), before);
  const accepted = await store.readSnapshot();
  const attempt = resolveAcceptanceFact(accepted, b);
  assert.equal(attempt.machineVerificationEvidence, hash(readFileSync(join(cwd, root(b), 'TEST_EVIDENCE.json'))));
  assert.equal(humanAcceptanceReadiness({ snapshot: accepted, cwd, currentCommit: before,
    requirement: accepted.readJson('requirements/' + b + '.json'),
    jointDeployment: attempt.deploymentSnapshot, machineVerificationEvidence: '0'.repeat(64) }).ok, false);
  const other = resolveAcceptanceFact(accepted, a);
  const decisionPath = item => 'acceptance/' + item.requirementId + '/' + item.attemptId + '-decision.json';
  accepted.writeJson(decisionPath(attempt), accepted.readJson(decisionPath(other)));
  assert.throws(() => resolveAcceptanceFact(accepted, b), { code: 'ACCEPTANCE_IDENTITY_INVALID' });
  await cli(gate);
  runGit(cwd, ['switch', 'main']);
  runGit(cwd, ['merge', '--no-ff', branch, '-m', 'test: integrate train']);
  runGit(cwd, ['push', 'origin', 'main']);
  await cli(['requirement', 'reconcile-merged', '--commit', runGit(cwd, ['rev-parse', 'HEAD'])]);
  for (const id of ids) await cli(['lifecycle', 'next', id, '--dry-run']);
});

test('API-only release and replay expose remaining occupancy, then the last decision frees dev', async t => {
  const f = await verified(t, ids);
  const { cli, lease, store, cwd } = f;
  const before = runGit(cwd, ['rev-parse', 'HEAD']);
  const { data } = await cli(freeze);
  assert.deepEqual(data.ids, ids);
  assert.equal(runGit(cwd, ['rev-parse', 'HEAD']), before);
  for (const replay of [false, true]) {
    const { data: result } = await cli(decision(a, 'released'));
    assert.equal(result.reused, replay);
    assert.equal(result.windowState, 'released');
    assert.equal(result.released, false);
    assert.equal(result.releasedEnvironment, false);
    assert.deepEqual(result.jointPending, [b]);
  }
  await assert.rejects(acquireLease({ ...lease, requirementId: a }), { code: 'FREEZE_ACTIVE' });
  const batch = { schemaVersion: 1, batchId: 'BATCH-API', candidateId: data.candidateId,
    reason: 'Missing backend contract', instructionRef: 'user-message:api-feedback',
    items: [{ feedbackId: 'FB-001', kind: 'correction' }] };
  const result = await reworkLifecycleBatch({ store, cwd, id: b, batch, clock });
  assert.equal(result.releasedEnvironment, true);
  assert.deepEqual(result.jointPending, []);
  const replay = (await cli(decision(a, 'released'))).data;
  assert.equal(replay.released, true);
  assert.deepEqual(replay.jointPending, []);
  assert.equal((await store.readSnapshot()).readJson('requirements/' + b + '.json').lifecycle, 'in_dev');
  await acquireLease({ ...lease, requirementId: b });
});

test('rework of one API member leaves the other available for acceptance and retries read live occupancy', async t => {
  const { cli, put } = await verified(t, ids);
  const { data } = await cli(freeze);
  const file = '.git/joint-feedback.json';
  put(file, { schemaVersion: 1, batchId: 'BATCH-API', candidateId: data.candidateId,
    reason: 'Missing backend contract', instructionRef: 'user-message:api-feedback',
    items: [{ feedbackId: 'FB-001', kind: 'correction' }] });
  const rework = ['lifecycle', 'rework-batch', a, '--batch', file];
  const first = (await cli(rework)).data;
  assert.equal(first.releasedEnvironment, false);
  assert.deepEqual(first.jointPending, [b]);
  const last = (await cli(accept(b))).data;
  assert.equal(last.releasedEnvironment, true);
  assert.deepEqual(last.jointPending, []);
  const replay = (await cli(rework)).data;
  assert.equal(replay.reused, true);
  assert.equal(replay.releasedEnvironment, true);
  assert.deepEqual(replay.jointPending, []);
});

test('only active auto approval for this epoch exempts an API member from manual acceptance', async t => {
  const { cli, store, lease } = await verified(t, ids);
  for (const id of ids) await cli(auto(id));
  assert.equal((await cli(freeze, true)).code, 'JOINT_NO_UI');
  await cli(gate);
  await store.update({ operation: 'fixture approval from a different epoch', mutate(snapshot) {
    const path = 'release-approvals/' + b + '.json';
    snapshot.writeJson(path, { ...snapshot.readJson(path), validationEpoch: 1 });
  } });
  // A concurrent withdrawal must invalidate the prepared list before it
  // consumes the lease. Simulate that race on the temporary store only.
  const raced = { readSnapshot: () => store.readSnapshot(), async update(options) {
    await cli(['release-approval', 'revoke', a, '--reason', 'Fixture concurrent withdrawal']);
    return store.update(options);
  } };
  await assert.rejects(enterJointFreeze({ ...lease, version, store: raced }), { code: 'FREEZE_VERIFICATION_REQUIRED' });
  assert.equal((await store.readSnapshot()).has('freezes/dev.json'), false);
  await cli(auto(a));
  assert.deepEqual((await cli(freeze)).data.ids, [b]);
  await cli(accept(b));
  await cli(gate);
  await cli(['release-approval', 'revoke', a, '--reason', 'Fixture withdraws automatic release']);
  const blocked = await cli(gate, true);
  assert.deepEqual(blocked.data.failures.map(e => e.code), ['HUMAN_ACCEPTANCE_REQUIRED']);
  await acquireLease({ ...lease, requirementId: a });
  assert.deepEqual((await cli(freeze)).data.ids, [a]);
  await cli(auto(a));
  assert.equal((await cli(gate, true)).data.failures[0].code, 'HUMAN_ACCEPTANCE_REQUIRED');
  await cli(accept(a));
  await cli(gate);
});

test('withdrawing backend authorization preserves the earlier UI signature on this exact build', async t => {
  const f = await verified(t, [b]);
  const { cli, store, lease } = f;
  await cli(auto(b));
  const { data } = await cli(freeze);
  assert.deepEqual(data.ids, [a]);
  await acceptMember({ ...f, data, snapshot: await store.readSnapshot() }, a);
  const signed = resolveAcceptanceFact(await store.readSnapshot(), a);
  await cli(['release-approval', 'revoke', b, '--reason', 'Fixture requests manual acceptance']);
  await acquireLease({ ...lease, requirementId: b });
  const result = await cli(freeze);
  assert.deepEqual(result.data.ids, [b]);
  assert.deepEqual(result.data.projectedIds, []);
  assert.deepEqual(resolveAcceptanceFact(await store.readSnapshot(), a), signed);
  await cli(accept(b));
  await cli(gate);
});
