import { jointDeployment } from '../trains.mjs';
import {
  CoordinationError,
  EXIT,
  createStore,
  requirePositionals,
} from './helpers.mjs';
import {
  EvidenceError,
  preflightMemberE2e,
  runRequiredTests,
} from '../evidence.mjs';
import {
  failLifecycle,
  lifecycleEvidenceShaFromRepository,
} from '../lifecycle.mjs';
import {
  assertLease,
  currentRevision,
  releaseLease,
  revisionMatchesDeployment,
} from '../leases.mjs';
import {
  assertBacklogProjectionScoped,
  assertProjectionBranch,
  publishBacklogProjection,
} from '../repository-projection.mjs';
import { loadSession } from '../worktrees.mjs';
import { showMixedEnvironment, validateMixedEnvironment } from '../mixed-environments.mjs';

export default {
  command: 'test',
  summary: 'Run declared acceptance commands',
  subcommands: [
    {
      key: 'test run',
      usage: 'test run <ID>',
      summary: 'Run the declared acceptance commands for a requirement in testing',
      options: [],
      handler: async ({ parsed, ctx }) => {
        requirePositionals(parsed, ['run', null]);
        return runMember(ctx, parsed.positionals[1]);
      },
    },
    {
      key: 'test joint',
      usage: 'test joint <version>',
      summary: 'Run each joint dev member serially, sharing only eligible local receipts',
      options: [],
      handler: async ({ parsed, ctx }) => {
        requirePositionals(parsed, ['joint', null]);
        const [, version] = parsed.positionals;
        const { cwd, env, clock } = ctx;
        const snapshot = await createStore({ ...env, COORD_REUSE_SHA: undefined }, clock).readSnapshot();
        const { deployment, ids } = jointDeployment({ cwd, snapshot, version });
        const head = currentRevision(cwd).commit;
        for (const id of ids) preflightMemberE2e({ cwd, id });
        const passed = [];
        try {
          for (const id of ids) {
            const { data } = await runMember(ctx, id, { deployment, head });
            passed.push(data);
          }
        } finally {
          for (const run of passed) run.publish();
        }
        return { message: `required tests passed for ${ids.join(', ')}`, data: {
          version, head, members: passed.map(({ path, evidence }) => ({
            id: evidence.requirement.id, path, outcome: evidence.outcome,
            reused: evidence.commands.filter(command => command.reused).length,
          })),
        } };
      },
    },
  ],
};

async function runMember(ctx, id, joint) {
  const { env, clock, cwd } = ctx;
  const store = createStore(joint ? { ...env, COORD_REUSE_SHA: undefined } : env, clock);
  const snapshot = await store.readSnapshot();
  if (joint) jointDeployment({ cwd, snapshot, version: joint.deployment.version });
  const requirementPath = `requirements/${id}.json`;
  if (!snapshot.has(requirementPath)) {
    throw new CoordinationError(`requirement is not claimed: ${id}`, {
      code: 'REQUIREMENT_NOT_FOUND',
    });
  }
  const requirement = snapshot.readJson(requirementPath);
  const projectionBranch = assertProjectionBranch({
    cwd,
    id,
    branch: requirement.branch,
    mergedCommit: requirement.mergeStatus === 'merged' ? requirement.mergedCommit : null,
  });
  if (requirement.lifecycle !== 'testing') {
    throw new CoordinationError(`${id} must be in testing before running required tests`, {
      code: 'INVALID_TRANSITION',
      exitCode: EXIT.INVALID_TRANSITION,
    });
  }
  let devLease = null;
  let devSnapshot = null;
  let runtimeSession = null;
  if (requirement.deliveryProfile === 'runtime') {
    runtimeSession = loadSession({ cwd, sessionId: env.COORD_SESSION_ID });
    devLease = await assertLease({
      store,
      cwd,
      resource: 'dev',
      requirementId: id,
      commit: 'HEAD',
      session: runtimeSession,
      clock,
    });
    const current = await store.readSnapshot();
    devSnapshot = current.has('deployments/dev.json')
      ? current.readJson('deployments/dev.json')
      : null;
  }
  const mixedEnvironment = requirement.deliveryProfile === 'runtime'
    ? await showMixedEnvironment({ store, requirementId: id }) : null;
  if (joint && (mixedEnvironment || JSON.stringify(joint.deployment) !== JSON.stringify(devSnapshot)
    || currentRevision(cwd).commit !== joint.head || requirement.version !== joint.deployment.version)) {
    throw new EvidenceError('joint deployment or checkout changed before testing', { code: 'JOINT_CANDIDATE_MISMATCH' });
  }
  const run = await runRequiredTests({
    deferPassed: Boolean(joint),
    cwd,
    id,
    requirement,
    environment: {
      devLease,
      devSnapshot,
      ...(mixedEnvironment ? { mixedEnvironment } : {}),
      // I-130 (review fix): informational mirror of the drift tolerance
      // runRequiredTests computes internally — anchored on the immutable
      // deployment snapshot commit, never the floating lease commit.
      devRevisionMatches: devSnapshot ? revisionMatchesDeployment({
        cwd,
        requirementId: id,
        fromCommit: devSnapshot.commit,
        toCommit: 'HEAD',
      }).matches : true,
      authoritative: requirement.deliveryProfile === 'runtime',
      targets: {
        e2eBaseUrl: env.E2E_BASE_URL ?? null,
        adminBaseUrl: env.ADMIN_BASE_URL ?? null,
        ...(mixedEnvironment ? { apiBaseUrl: env.API_BASE_URL ?? null } : {}),
      },
    },
    clock,
    validateEnvironmentAfterRun: requirement.deliveryProfile === 'runtime'
      ? async () => {
        // A new store avoids the CLI's read cache for the post-run guard.
        const fresh = createStore({ ...env, COORD_REUSE_SHA: undefined }, clock);
        const currentLease = await assertLease({
          store: fresh,
          cwd,
          resource: 'dev',
          requirementId: id,
          commit: 'HEAD',
          session: runtimeSession,
          clock,
        });
        const current = await fresh.readSnapshot();
        if (joint) jointDeployment({ cwd, snapshot: current, version: joint.deployment.version });
        const currentDeployment = current.has('deployments/dev.json')
          ? current.readJson('deployments/dev.json')
          : null;
        if (mixedEnvironment) {
          const currentMixed = await showMixedEnvironment({ store: fresh, requirementId: id });
          if (currentMixed?.identitySha256 !== mixedEnvironment.identitySha256 || currentMixed.invalidated === true) throw new EvidenceError('mixed environment fact changed while testing', { code: 'MIXED_IDENTITY_CHANGED' });
          await validateMixedEnvironment({ cwd, requirement, environment: mixedEnvironment, devLease: currentLease, devSnapshot: currentDeployment, clock });
        }
        if ((joint && currentRevision(cwd).commit !== joint.head) || JSON.stringify(currentDeployment) !== JSON.stringify(devSnapshot)) {
          throw new EvidenceError('dev deployment changed while required tests were running', {
            code: 'DEV_DEPLOYMENT_CHANGED',
          });
        }
      }
      : undefined,
  });
  if (run.evidence.outcome !== 'passed') {
    const failures = run.evidence.commands.filter(command => command.exitCode !== 0);
    const environmentFailed = run.evidence.environmentValidation?.outcome === 'failed';
    const environmentRecoverable = environmentFailed && [
      'DEV_DEPLOYMENT_CHANGED', 'LEASE_EXPIRED', 'NOT_LEASE_HOLDER', 'RESOURCE_OCCUPIED',
      'MIXED_LEASE_CHANGED', 'MIXED_IDENTITY_CHANGED', 'MIXED_RUNNER_STOPPED',
      'MIXED_RUNNER_REQUIRED', 'FREEZE_ACTIVE',
    ].includes(run.evidence.environmentValidation.code);
    const commandsRecoverable = failures.every(command => ['readiness', 'schema', 'fixture', 'network', 'interrupted'].includes(command.failure?.kind));
    if (run.evidence.sourceValidation?.outcome !== 'failed' && commandsRecoverable
      && (!environmentFailed || environmentRecoverable) && (failures.length > 0 || environmentRecoverable)) {
      throw new EvidenceError(`test execution is blocked for ${id}; repair the reported prerequisite before resuming`, {
        code: 'TEST_EXECUTION_BLOCKED', data: { evidencePath: run.path, lifecycle: 'testing',
          failures: failures.map(command => ({ command: command.argv, ...command.failure })),
          ...(environmentFailed ? { environment: run.evidence.environmentValidation } : {}),
          recovery: { cwd, requirementId: id, command: `pnpm coord test run ${id} --json` } },
      });
    }
    let lifecycle;
    let published;
    let lifecycleFailure;
    try {
      assertBacklogProjectionScoped({ cwd, id });
      lifecycle = await failLifecycle({
        store,
        cwd,
        id,
        reason: 'one or more required test commands failed',
        evidenceSha: lifecycleEvidenceShaFromRepository({ cwd, id }),
        clock,
      });
      published = publishBacklogProjection({
        cwd,
        remote: store.remote,
        branch: projectionBranch,
        id,
        message: `docs(docs): project ${id} to ${lifecycle.lifecycle} [${id}]`,
      });
    } catch (error) {
      lifecycleFailure = error;
    }
    let leaseCleanup;
    if (requirement.deliveryProfile === 'runtime' && env.COORD_SESSION_ID) {
      try {
        const released = await releaseLease({
          store,
          cwd,
          resource: 'dev',
          session: loadSession({ cwd, sessionId: env.COORD_SESSION_ID }),
          clock,
        });
        leaseCleanup = {
          released: true,
          operationId: released.operationId,
        };
      } catch (error) {
        leaseCleanup = {
          released: false,
          code: typeof error?.code === 'string' ? error.code : 'LEASE_CLEANUP_FAILED',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (lifecycleFailure) {
      lifecycleFailure.data = {
        ...(lifecycleFailure.data ?? {}),
        evidencePath: run.path,
        ...(published ? { published } : {}),
        ...(leaseCleanup ? { leaseCleanup } : {}),
      };
      throw lifecycleFailure;
    }
    throw new EvidenceError(`required tests failed for ${id}`, {
      code: 'REQUIRED_TESTS_FAILED',
      data: {
        evidencePath: run.path,
        lifecycle,
        ...(published ? { published } : {}),
        ...(leaseCleanup ? { leaseCleanup } : {}),
      },
    });
  }
  return { message: `required tests passed for ${id}`, data: run };
}
