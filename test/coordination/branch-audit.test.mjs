import assert from 'node:assert/strict';
import test from 'node:test';

import { bindRequirementBranch } from '../../lib/coordination/requirements.mjs';
import { auditBranches } from '../../lib/coordination/branch-audit.mjs';
import { createGitFixture, runGit } from './fixtures.mjs';

test('branch audit reports a primary checkout drift and missing registered train ref', (t) => {
  const fixture = createGitFixture(t);
  runGit(fixture.clientA, ['switch', '-c', 'feature/I-001/example']);
  const snapshot = {
    paths: () => ['requirements/I-001.json', 'versions/v0.35.0.json'],
    readJson(path) {
      if (path === 'requirements/I-001.json') {
        return { id: 'I-001', lifecycle: 'in_dev', branch: 'feature/I-001/example' };
      }
      return {
        version: 'v0.35.0', requirements: ['I-001'], train: {
          version: 'v0.35.0', branch: 'train/v0.35.0', baseCommit: runGit(fixture.clientA, ['rev-parse', 'main']), candidateCommit: null, status: 'open', members: ['I-001'],
        },
      };
    },
  };
  const result = auditBranches({ cwd: fixture.clientA, snapshot, remote: 'origin' });
  assert.equal(result.ok, false);
  assert.ok(result.findings.some((finding) => finding.code === 'PRIMARY_WORKTREE_NOT_MAIN'));
  assert.ok(result.findings.some((finding) => finding.code === 'TRAIN_REMOTE_BRANCH_MISSING'));
});

test('B-309 only registered train members may share the branch and keep their feature sources', async t => {
  const { clientA: cwd } = createGitFixture(t);
  const version = 'v0.9.1', branch = 'train/' + version;
  const ids = ['I-002', 'B-003'];
  const baseCommit = runGit(cwd, ['rev-parse', 'main']);
  const train = { branch, version, members: [...ids], baseCommit, candidateCommit: null, status: 'open' };
  const registry = { version, train, requirements: [...ids] };
  const facts = new Map([['versions/' + version + '.json', registry]]);
  const snapshot = { paths: () => [...facts.keys()], readJson: path => facts.get(path), has: path => facts.has(path) };
  snapshot.writeJson = (path, data) => facts.set(path, data);
  const store = { update: ({ mutate }) => mutate(snapshot), clock: () => new Date() };
  const remoteRef = name => runGit(cwd, ['update-ref', 'refs/remotes/origin/' + name, baseCommit]);
  remoteRef(branch);
  for (const id of ids) {
    const source = 'feature/' + id + '/own';
    facts.set('requirements/' + id + '.json', { id, version, branch: source, lifecycle: 'in_dev' });
    await bindRequirementBranch({ store, id, branch, force: true });
    assert.equal(facts.get('requirements/' + id + '.json').trainSourceBranch, source);
    remoteRef(source);
  }
  const audit = () => auditBranches({ cwd, snapshot }).findings.map(f => f.code);
  assert.deepEqual(audit(), []);
  train.status = 'candidate';
  train.candidateCommit = baseCommit;
  assert.deepEqual(audit(), []);
  const second = facts.get('requirements/B-003.json');
  for (const [object, key, wrong] of [
    [second, 'version', 'v0.9.2'], [registry, 'requirements', ids.slice(0, 1)],
    [train, 'members', ids.slice(0, 1)], [train, 'members', [...ids, ids[1]]],
    [train, 'branch', 'train/v0.9.2'], [train, 'status', 'closed'],
  ]) {
    const original = object[key];
    object[key] = wrong;
    const codes = audit();
    assert.ok(codes.includes('REQUIREMENT_BOUND_TO_TRAIN'), key);
    assert.ok(codes.includes('DUPLICATE_BRANCH_BINDING'), key);
    object[key] = original;
  }
  await bindRequirementBranch({ store, id: 'B-003', branch: 'feature/B-003/own', force: true });
  assert.equal(facts.get('requirements/B-003.json').trainSourceBranch, undefined);
  assert.deepEqual(audit(), []);
  remoteRef('feature/B-003/untracked');
  assert.deepEqual(audit(), ['ORPHAN_REMOTE_BRANCH']);
});
