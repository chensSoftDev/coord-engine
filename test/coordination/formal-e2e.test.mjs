import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createGitFixture, runGit } from './fixtures.mjs';
import { setup, ids, root } from './joint-dev-fixture.mjs';
import { renewLease } from '../../lib/coordination/leases.mjs';
import { runRequiredTests, validateTestEvidence } from '../../lib/coordination/evidence.mjs';
import { loadE2eExpectations, runE2eWithCoverage } from '../../lib/e2e-coverage.mjs';

const id = 'I-002';
const version = 'v0.9.1';
const requirement = { id, version, workflowVersion: 2, acceptanceWorkflowVersion: 1, deliveryProfile: 'runtime' };

function fixture(t, command) {
  const { clientA: cwd } = createGitFixture(t);
  const put = (path, value) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), typeof value === 'string' ? value : JSON.stringify(value));
  };
  put('package.json', { scripts: { e2e: 'node scripts/local-e2e.mjs' } });
  put('scripts/local-e2e.mjs', '// never executed');
  put('scripts/run-isolated-e2e.mjs', '// never executed');
  put('deploy/release-manifests/' + version + '.env',
    ['RELEASE_VERSION=' + version, 'RELEASE_REQUIREMENTS=I-002,I-003', 'RELEASE_SERVICES=web,admin', ''].join('\n'));
  const root = 'docs/product/current/' + id + '-member/';
  put(root + 'ACCEPTANCE.md', ['```coord-required', command, '```', ''].join('\n'));
  const runs = [['admin', 'local'], ['admin', 'shared-dev'], ['web', 'shared-dev']].map(([app, mode]) => {
    const file = 'apps/' + app + '/e2e/items.spec.ts';
    put(file, '// committed case');
    return { app, mode, cases: [{ id: 'AC-001', file, title: 'Items › Save', project: 'chromium' }] };
  });
  put(root + 'E2E_EXPECTATIONS.json', { schemaVersion: 1, requirementId: id, runs });
  runGit(cwd, ['add', '.']);
  runGit(cwd, ['commit', '-m', 'test: formal E2E member']);
  const commit = runGit(cwd, ['rev-parse', 'HEAD']);
  return { cwd, id, requirement, environment: { devLease: { version },
    devSnapshot: { version, commit, services: ['admin', 'web'], joint: true } } };
}

test('B-309 formal checks refuse sibling IDs, duplicates, malformed IDs and no-op commands before execution', async t => {
  for (const command of [
    'pnpm e2e --requirement I-003', 'node scripts/local-e2e.mjs --requirement I-003',
    'pnpm e2e --requirement I-002 --requirement I-002', 'pnpm e2e --requirement',
    'pnpm e2e --requirement I-002 -- --requirement I-003',
    'pnpm e2e --dry-run', 'pnpm e2e --dry-run=true', 'pnpm e2e --help', 'pnpm e2e -- --list',
    'node scripts/run-isolated-e2e.mjs --requirement I-003 --pool',
    'node scripts/run-isolated-e2e.mjs --requirement I-002 --dry-run',
    'node scripts/run-isolated-e2e.mjs --pool',
  ]) {
    let calls = 0;
    await assert.rejects(runRequiredTests({ ...fixture(t, command), runner: () => { calls++; return { exitCode: 0 }; } }),
      { code: /^E2E_(REQUIREMENT_MISMATCH|NON_EXECUTING_OPTION)$/ }, command);
    assert.equal(calls, 0);
  }
});

async function emitReceipt({ cwd, env }, app, mode = 'shared-dev') {
  const contract = loadE2eExpectations({ cwd, requirementId: id, app, mode, required: true });
  const test = { projectName: 'chromium', expectedStatus: 'passed', status: 'expected', results: [{ status: 'passed' }] };
  const report = { config: { rootDir: join(cwd, 'apps', app, 'e2e') }, errors: [],
    suites: [{ title: 'items', specs: [{ file: 'items.spec.ts', id: 'save', title: 'Items › Save', tests: [test] }] }] };
  return runE2eWithCoverage({ cwd, contract, command: ['fake-playwright'], env,
    runId: env['LUGGAGE_COORD_E2E_' + app.toUpperCase() + '_RUN_ID'],
    runner({ env }) { writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(report)); return { status: 0 }; } });
}

test('B-309 zero exit cannot replace a fresh complete set of same-member execution receipts', async t => {
  const inputs = fixture(t, 'pnpm e2e --requirement I-002');
  const run = async action => (await runRequiredTests({ ...inputs, runner: async args => {
    await action(args);
    return { exitCode: 0 };
  } })).evidence;
  const good = await run(async args => {
    assert.equal(args.env.REQUIREMENT_ID, id);
    for (const app of ['admin', 'web']) await emitReceipt(args, app);
  });
  assert.equal(good.outcome, 'passed');
  assert.deepEqual(good.commands[0].e2eReceipts.map(item => item.app).sort(), ['admin', 'web']);
  await validateTestEvidence(inputs);
  for (const partial of [async () => {}, args => emitReceipt(args, 'admin')]) {
    const failed = await run(partial);
    assert.equal(failed.outcome, 'failed');
    assert.match(failed.commands[0].stderrSummary, /E2E_REPORT_INVALID/);
  }
});

test('B-309 fresh receipts reject sibling attribution and changed execution bytes', async t => {
  const inputs = fixture(t, 'node scripts/local-e2e.mjs --app web');
  for (const tamper of ['member', 'bytes']) {
    const result = await runRequiredTests({ ...inputs, runner: async args => {
      const receipt = await emitReceipt(args, 'web');
      if (tamper === 'member') writeFileSync(receipt.reportPath, JSON.stringify({ ...receipt, requirementId: 'I-003' }));
      else writeFileSync(receipt.executionReport.path, '{}');
      return { exitCode: 0 };
    } });
    assert.equal(result.evidence.outcome, 'failed');
    assert.match(result.evidence.commands[0].stderrSummary, /E2E_REPORT_INVALID/);
  }
});

test('B-309 isolated form verifies the local admin run for its own member', async t => {
  const inputs = fixture(t, 'node scripts/run-isolated-e2e.mjs --requirement I-002 --pool');
  const result = await runRequiredTests({ ...inputs, runner: async args => {
    await emitReceipt(args, 'admin', 'local');
    return { exitCode: 0 };
  } });
  assert.equal(result.evidence.outcome, 'passed');
  assert.equal(result.evidence.commands[0].e2eReceipts[0].mode, 'local');
  const source = JSON.parse(readFileSync(result.path, 'utf8'));
  source.commands[0].e2eReceipts[0].requirementId = 'I-003';
  writeFileSync(result.path, JSON.stringify(source));
  await assert.rejects(validateTestEvidence(inputs), error =>
    error.data.failures.some(item => item.code === 'E2E_RECEIPT_MISMATCH'));
});

test('B-309 joint CLI checks every member before starting and binds separate member receipts', async t => {
  const { put, commit, lease, deploy, cwd, cli, path } = await setup(t, { scenarios: true });
  const commands = id => ['```coord-required', 'node scripts/local-e2e.mjs --app web --requirement ' + id, '```', ''].join('\n');
  for (const id of ids) put(root(id) + '/ACCEPTANCE.md', commands(id));
  // Exercise the real child process boundary in the fixture, using a local
  // report writer in place of Playwright. No browser or network calls.
  put('scripts/local-e2e.mjs', [
    'import { loadE2eExpectations, runE2eWithCoverage } from ' + JSON.stringify(new URL('../../lib/e2e-coverage.mjs', import.meta.url).href) + ';',
    "import { writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const id = process.env.REQUIREMENT_ID;',
    emitReceipt.toString(),
    "await emitReceipt({ cwd: process.cwd(), env: process.env }, 'web');",
  ].join('\n'));
  commit('test: formal joint E2E commands for both members');
  put(path, readFileSync(join(cwd, path), 'utf8').replace(/RELEASE_COMMIT_SHA=.*/, 'RELEASE_COMMIT_SHA=' + runGit(cwd, ['rev-parse', 'HEAD'])));
  await renewLease(lease);
  await cli(deploy);

  put(root(ids[1]) + '/ACCEPTANCE.md', commands(ids[0]));
  const command = ['test', 'joint', version];
  assert.equal((await cli(command, true)).code, 'E2E_REQUIREMENT_MISMATCH');
  assert.equal(existsSync(join(cwd, '.git/coordination/e2e-reports')), false);
  put(root(ids[1]) + '/ACCEPTANCE.md', commands(ids[1]));
  await cli(command);
  const receipts = ids.map(id => JSON.parse(readFileSync(join(cwd, root(id), 'TEST_EVIDENCE.json'))).commands[0].e2eReceipts[0]);
  assert.deepEqual(receipts.map(item => item.requirementId), ids);
  assert.notEqual(receipts[0].coverageSha256, receipts[1].coverageSha256);
});
