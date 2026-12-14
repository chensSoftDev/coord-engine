import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderUserAcceptanceGuide } from '../../lib/coordination/acceptance-scenarios.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { main } from '../../lib/coordination/cli.mjs';
import { GitCoordinationStore } from '../../lib/coordination/git-store.mjs';
import { acquireLease, renewLease } from '../../lib/coordination/leases.mjs';
import { initializeSession } from '../../lib/coordination/worktrees.mjs';
import { prepareReview, recordReview } from '../../lib/coordination/reviews.mjs';
import { createGitFixture, createMemoryIo, runGit } from './fixtures.mjs';

const version = 'v0.9.1', branch = 'train/' + version, ids = ['I-002', 'I-003'];
const clock = () => new Date('2026-10-25T02:00:00.000Z');
const root = id => 'docs/product/current/' + id + '-member';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');

const hash = data => createHash('sha256').update(data).digest('hex');
function scenarioPlan(id) {
  return { schemaVersion: 1, requirementId: id, baselineSource: root(id) + '/UX_SPEC.md',
    scenarios: ['business', 'ui-ux'].map((kind, i) => ({
      id: i ? 'AC-VIEW' : 'AC-SAVE', title: i ? 'Form layout' : 'Save item', kind, role: 'editor', entry: '/items',
      testData: 'fixture item', changesData: !i, steps: [{ action: 'Save the item', expected: 'Saved item appears' }],
      result: 'Item displayed', recovery: 'Reopen the item', cleanup: 'Delete fixture', uxRefs: ['S01'], dependsOn: [], isolation: id,
    })) };
}

// Synthetic reports only in this throwaway Git remote. Exercise the real
// scenario handoff checks, including per-requirement evidence and log roots.
function selfCheck({ cwd, put }, id) {
  const evidence = readFileSync(join(cwd, root(id), 'TEST_EVIDENCE.json'));
  const sha = hash(evidence);
  const logs = '.git/coordination/e2e-reports/' + id + '/run/';
  const file = 'items.spec.ts';
  const execution = JSON.stringify({ config: { rootDir: join(cwd, 'apps/web/e2e') }, errors: [],
    suites: [{ title: file, file, specs: [], suites: [{ title: 'Items', file,
      specs: [{ id: 'case', title: 'Save', file, tests: [{ projectName: 'chromium', expectedStatus: 'passed',
        status: 'expected', results: [{ status: 'passed' }] }] }] }] }] });
  put(logs + 'execution.json', execution);
  const receipt = JSON.stringify({ schemaVersion: 1, requirementId: id, app: 'web', mode: 'shared-dev',
    commit: JSON.parse(evidence).testedCommit, outcome: 'passed',
    expectations: { sha256: hash(readFileSync(join(cwd, root(id), 'E2E_EXPECTATIONS.json'))) },
    executionReport: { path: join(cwd, logs, 'execution.json'), sha256: hash(execution) } });
  put(logs + 'coverage.json', receipt);
  const baselineScreenshot = root(id) + '/reviews/screenshots/base.png';
  const actualScreenshot = root(id) + '/reviews/screenshots/result.png';
  put(baselineScreenshot, image);
  put(actualScreenshot, Buffer.concat([image, Buffer.from([1])]));
  const plan = scenarioPlan(id);
  put(root(id) + '/self-check/' + sha + '/AGENT_SELF_CHECK.json', { schemaVersion: 1, requirementId: id,
    planSha256: hash(JSON.stringify(plan)), machineVerificationEvidence: sha, frontendIdentity: null,
    e2eReports: [{ path: join(cwd, logs, 'coverage.json'), sha256: hash(receipt) }],
    results: plan.scenarios.map(s => ({ scenarioId: s.id, outcome: 'pass', channel: 'browser', backend: 'live',
      initialLoad: 'pass', finalResult: 'pass', readBack: 'pass', cleanup: 'pass', issues: [],
      observations: s.steps.map(step => step.expected), evidence: [actualScreenshot],
      ...(s.kind === 'ui-ux' ? { baselineScreenshot, actualScreenshot } : {}) })) });
}

async function setup(t, { manifest = ids, fail = false, scenarios = false, backendIds = [], services, changes = {} } = {}) {
  const app = id => backendIds.includes(id) ? 'api' : 'web';
  const deployed = services ?? [...new Set(ids.map(app))].sort();
  const { clientA: cwd, tempRoot } = createGitFixture(t);
  const store = new GitCoordinationStore({ cwd, remote: 'origin', branch: 'coordination', tempRoot, clock });
  await store.initialize({ fromBacklog: 'BACKLOG.md' });
  const put = (path, data) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
  };
  const commit = message => {
    runGit(cwd, ['add', '.']);
    runGit(cwd, ['commit', '-m', message]);
    runGit(cwd, ['push', '-u', 'origin', 'HEAD']);
  };
  mkdirSync(join(cwd, 'node_modules'));
  put('package.json', { private: true, scripts: { lint: 'echo lint >> .git/executions' } });
  put('apps/web/Dockerfile', 'FROM scratch\nCOPY apps/web ./apps/web\n');
  put('.agents/runtime-artifact-inputs.json', { schemaVersion: 1, services: { web: { includes: ['apps/web/**'], excludes: [] } } });
  put('.agents/coord-required-inputs.json', { schemaVersion: 1, commands: [
    { argv: ['pnpm', 'lint'], includes: ['package.json'], excludes: [], lockfiles: [] },
  ] });
  put('scripts/test-release-gate-fixture.sh', 'echo "$REQUIREMENT_ID" >> .git/executions\n' +
    (fail ? 'test "$REQUIREMENT_ID" != I-003\n' : 'exit 0\n'));
  put('BACKLOG.md', '| ID | 需求描述 | 需迁移 | 当前状态 | Version | 备注 |\n');
  commit('test: shared test tooling on main');
  const baseCommit = runGit(cwd, ['rev-parse', 'HEAD']);
  runGit(cwd, ['switch', '-c', branch]);
  for (const [path, content] of Object.entries(changes)) put(path, content);
  put('BACKLOG.md', ['| ID | 需求描述 | 需迁移 | 当前状态 | Version | 备注 |',
    ...ids.map(id => '| ' + id + ' | fixture | 否 | 🧪 Testing | ' + version + ' | fixture |'), ''].join('\n'));
  put('deploy/release-manifests/' + version + '.env', [
    'RELEASE_VERSION=' + version, 'RELEASE_REQUIREMENTS=' + manifest.join(','),
    'RELEASE_DELIVERY_PROFILE=runtime', 'RELEASE_SERVICES=' + deployed.join(','), ''].join('\n'));
  for (const id of ids) {
    put(root(id) + '/ACCEPTANCE.md', ['# Gate', '```coord-required', 'pnpm lint', 'bash scripts/test-release-gate-fixture.sh', '```', ''].join('\n'));
    for (const file of ['FEEDBACK', 'TRACEABILITY']) put(root(id) + '/' + file + '.json', { schemaVersion: 1, requirementId: id, items: [] });
    put(root(id) + '/UX_SPEC.md', '# Baseline\n');
    put(root(id) + '/TECH_DESIGN.md', '# Design\n');
    if (scenarios && app(id) === 'web') {
      const plan = scenarioPlan(id);
      put(root(id) + '/TECH_DESIGN.md', ['# Design', '```acceptance-scenarios', JSON.stringify(plan), '```', ''].join('\n'));
      put(root(id) + '/USER_ACCEPTANCE.md', renderUserAcceptanceGuide(plan));
      put(root(id) + '/E2E_EXPECTATIONS.json', { schemaVersion: 1, requirementId: id, runs: [
        { app: 'web', mode: 'shared-dev', cases: [{ id: 'AC-SAVE', file: 'apps/web/e2e/items.spec.ts', title: 'Items › Save', project: 'chromium' }] },
      ] });
      put('apps/web/e2e/items.spec.ts', '// test fixture\n');
    }
  }
  commit('test: train with two independent requirements');
  await store.update({ operation: 'fixture train', mutate(snapshot) {
    snapshot.writeJson('versions/' + version + '.json', { schemaVersion: 1, version, requirements: ids,
      train: { schemaVersion: 1, version, branch, status: 'open', baseCommit, candidateCommit: null, members: ids } });
    for (const id of ids) snapshot.writeJson('requirements/' + id + '.json', {
      schemaVersion: 1, id, title: 'fixture', workflowVersion: 2, workflowEpoch: 0, validationEpoch: 0,
      acceptanceWorkflowVersion: 1, ...(scenarios ? { scenarioAcceptanceVersion: 1 } : {}), uxImpact: 'none',
      resources: { services: [app(id)], files: ['deploy/release-manifests/' + version + '.env', 'apps/' + app(id) + '/**'] },
      lifecycle: 'testing', branch, version, deliveryProfile: 'runtime',
      lifecycleHistory: [{ type: 'advance', from: 'dev_deployed', to: 'testing', at: clock().toISOString() }],
    });
  } });
  const session = initializeSession({ cwd, agent: 'test', user: 'owner', host: 'fixture', clock });
  const env = { COORD_CWD: cwd, COORD_SESSION_ID: session.sessionId, COORD_REMOTE: 'origin', COORD_BRANCH: 'coordination', COORD_TEMP_ROOT: tempRoot };
  const cli = async (args, failure = false) => {
    const memory = createMemoryIo();
    const status = await main([...args, '--json'], { ...memory.io, env, clock });
    const output = [...memory.stdout, ...memory.stderr].join('');
    assert.equal(status !== 0, failure, output.slice(0, 1200));
    return JSON.parse(output);
  };
  const lease = { store, cwd, resource: 'dev', session, ttl: '1h', clock };
  await acquireLease({ ...lease, requirementId: ids[0] });
  const path = 'deploy/dev-releases/' + version + '/snapshot.env';
  put(path, ['STAGE=dev', 'REQUIREMENT_ID=' + ids[0], 'RELEASE_VERSION=' + version,
    'RELEASE_COMMIT_SHA=' + runGit(cwd, ['rev-parse', 'HEAD']), 'RELEASE_BRANCH=' + branch,
    'RELEASE_SERVICES=' + deployed.join(','), 'DECLARED_RELEASE_SERVICES=' + deployed.join(','),
    ...deployed.flatMap(name => [name.toUpperCase() + '_IMAGE_ID=sha256:' + 'e'.repeat(64), name.toUpperCase() + '_IMAGE_TAG=' + name + ':' + version]),
    'DEPLOYMENT_STATUS=success', 'SUCCEEDED_AT=' + clock().toISOString().replace('.000Z', 'Z'), ''].join('\n'));
  const deploy = ['deployment', 'record', 'dev', '--requirement', ids[0], '--snapshot', path, '--joint'];
  const review = async id => {
    const snapshot = await store.readSnapshot();
    const requirement = snapshot.readJson('requirements/' + id + '.json');
    const stage = 'verification';
    const prepared = prepareReview({ snapshot, cwd, requirement, stage });
    return recordReview({ store, cwd, id, stage, session, clock, report: { schemaVersion: 1, requirementId: id, stage,
      subjectFingerprint: prepared.subjectFingerprint, verdict: 'pass', findings: [], feedbackIds: [] } });
  };
  return { cli, deploy, lease, store, cwd, put, commit, review, path };
}

async function openWindow(t, scenarios = false) {
  const fixture = await setup(t, { scenarios });
  const { cli, deploy, lease, store, cwd, commit, review } = fixture;
  const fact = (await cli(deploy)).data.deployment;
  assert.deepEqual(fact.requirementIds, ids);
  assert.deepEqual((await cli(deploy)).data.deployment, fact);
  await cli(['test', 'joint', 'v0.9.2'], true);
  const next = (await cli(['what-next', ids[1]])).data.next;
  assert.equal(next.joint.test, 'pnpm coord test joint ' + version + ' --json');
  assert.equal(next.command, 'pnpm coord freeze joint ' + version + ' --json');
  assert.equal((await cli(deploy.slice(0, -1), true)).code, 'JOINT_REPLAY_REQUIRED');
  const run = await cli(['test', 'joint', version]);
  assert.deepEqual(run.data.members.map(m => m.id), ids);
  assert.deepEqual(readFileSync(join(cwd, '.git/executions'), 'utf8').trim().split('\n'), ['lint', ...ids]);
  if (scenarios) for (const id of ids) selfCheck(fixture, id);
  commit('test: record both independent reports');
  await renewLease(lease);
  const freeze = ['freeze', 'joint', version];
  await review(ids[0]);
  assert.equal((await cli(freeze, true)).data.id, ids[1]);
  assert.equal((await store.readSnapshot()).has('acceptance/I-002/current.json'), false);
  await review(ids[1]);
  const { data } = await cli(freeze);
  const snapshot = await store.readSnapshot();
  assert.deepEqual(snapshot.readJson('freezes/dev.json').jointPending, ids);
  return { ...fixture, data, snapshot };
}

async function acceptMember({ snapshot, put, commit, cli, data }, id) {
  const attemptId = snapshot.readJson('acceptance/' + id + '/current.json').attemptId;
  const attempt = snapshot.readJson('acceptance/' + id + '/' + attemptId + '.json');
  const current = root(id) + '/acceptance/' + attemptId;
  put(current + '/screenshots/baseline.png', image);
  put(current + '/screenshots/actual.png', Buffer.concat([image, Buffer.from([1])]));
  put(current + '/UI_ACCEPTANCE.json', { schemaVersion: 1, requirementId: id, attemptId, candidateId: data.candidateId,
    machineVerificationEvidence: attempt.machineVerificationEvidence, frontendIdentity: null, baselineSource: root(id) + '/UX_SPEC.md',
    interactions: [{ id: 'INT-001', scenarioId: 'AC-SAVE', scenario: 'Save', expected: 'Saved value appears', observed: 'Saved value appeared', outcome: 'pass' }],
    visualComparisons: [{ id: 'VIS-001', scenarioId: 'AC-VIEW', scenario: 'Layout', expected: 'Matches prototype', observed: 'Matches prototype', outcome: 'match',
      baselineScreenshot: current + '/screenshots/baseline.png', actualScreenshot: current + '/screenshots/actual.png' }] });
  commit('test: UI evidence for ' + id);
  const accept = ['freeze', 'unfreeze', 'dev', '--requirement', id, '--outcome', 'accepted', '--reason', 'Fixture approval'];
  await cli(accept, true);
  const decision = [...accept, '--authorized-by', 'fixture', '--instruction-ref', 'user-message:fixture'];
  await cli(decision);
  await cli(decision);
}

export { setup, openWindow, acceptMember, ids, version, clock, root, image, hash, selfCheck, scenarioPlan, branch };
