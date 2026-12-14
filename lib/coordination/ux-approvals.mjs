import { spawnSync } from 'node:child_process';

import { actor, knownSession, revisionMatchesDeployment } from './leases.mjs';
import { inspectUxArtifacts, prototypeScheme } from './ux-artifacts.mjs';
import { parseUxItemChecklist, validateUxTrialCoverage } from './ux-item-acceptance.mjs';
import { reviewRepository } from './feedback.mjs';
import { resolveAcceptanceFact } from './ui-acceptance.mjs';
import { assertRequirementId } from './validation.mjs';

export class UxApprovalError extends Error {
  constructor(message, { code, exitCode = 14, data = {} } = {}) {
    super(message);
    this.name = 'UxApprovalError';
    this.code = code;
    this.exitCode = exitCode;
    this.data = data;
  }
}

const pathFor = (id) => `ux-approvals/${assertRequirementId(id)}.json`;
const disallowed = (env) => ['CI', 'GITHUB_ACTIONS', 'CODEX_AUTOMATION', 'CRON'].some((key) => ['1', 'true'].includes(String(env[key] ?? '').toLowerCase()));

function activeFact(snapshot, id) {
  if (!snapshot.has(pathFor(id))) return null;
  try {
    const fact = snapshot.readJson(pathFor(id));
    if (fact.schemaVersion !== 1 || fact.requirementId !== id || !fact.authorizedBy
      || !fact.instructionRef?.startsWith('user-message:') || !fact.actor?.sessionId
      || !fact.approvedCommit || !fact.fingerprint || !fact.version) return null;
    return fact.revoked ? null : fact;
  } catch { return null; }
}

export function showUxApproval({ snapshot, id }) {
  return activeFact(snapshot, assertRequirementId(id));
}

export function inspectUxItemApprovalInput({ cwd, requirement, artifacts, existingApproval }) {
  if (requirement.uxItemAcceptanceVersion !== 1 || !artifacts.ok) return null;
  const repo = reviewRepository({ cwd, ref: artifacts.commit });
  const source = repo.read(artifacts.specPath);
  if (requirement.uxItemAcceptanceBridge && existingApproval
    && existingApproval.fingerprint === artifacts.fingerprint
    && !/^```ux-item-checks[ \t]*$/m.test(source)) return null;
  const checklist = parseUxItemChecklist(source, requirement.id);
  validateUxTrialCoverage({ repo, checklist, requirementId: requirement.id });
  return checklist;
}

function isAncestor(cwd, ancestor, descendant) {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd, stdio: 'ignore', maxBuffer: 64 * 1024 * 1024,
  }).status === 0;
}

function frozenUxApprovalAttempt({ snapshot, cwd, requirement, branch, artifacts }) {
  const { id, version } = requirement;
  const candidate = resolveAcceptanceFact(snapshot, id);
  const previous = activeFact(snapshot, id);
  const mismatch = message => new UxApprovalError(message, { code: 'UX_APPROVAL_FROZEN_PACKAGE_MISMATCH' });
  if (requirement.acceptanceWorkflowVersion !== 1 || !candidate?.attemptId || candidate.windowState !== 'active'
    || candidate.version !== version || candidate.branch !== branch || candidate.validationEpoch !== (requirement.validationEpoch ?? 0)
    || previous?.version !== version || !isAncestor(cwd, previous.approvedCommit, candidate.commit)) {
    throw mismatch('refreshing UX during user acceptance requires the current frozen candidate and its previous approval');
  }
  const drift = revisionMatchesDeployment({ cwd, requirementId: id, fromCommit: candidate.commit, toCommit: artifacts.commit });
  if (!drift.matches || (drift.policy && drift.policy.classification !== 'evidence-neutral')) {
    throw mismatch('current checkout no longer matches the frozen candidate');
  }
  const frozen = inspectUxArtifacts({ cwd, id, ref: candidate.commit, requireFeedbackDefinitions: true });
  const approvedUx = inspectUxArtifacts({ cwd, id, ref: previous.approvedCommit });
  const frozenUx = inspectUxArtifacts({ cwd, id, ref: candidate.commit });
  if (!frozen.ok || frozen.fingerprint !== artifacts.fingerprint
    || !approvedUx.ok || !frozenUx.ok || approvedUx.fingerprint !== frozenUx.fingerprint) {
    throw mismatch('refresh requires the frozen UX package and unchanged previously approved specification and prototype');
  }
  return candidate.attemptId;
}

export function evaluateUxReadiness({ snapshot, cwd, requirement, ref = 'HEAD' }) {
  const id = assertRequirementId(requirement.id);
  if (requirement.uxImpact === undefined) return { ok: true, exempt: 'legacy', missing: [] };
  if (requirement.uxImpact === 'none') return { ok: true, exempt: 'declared-none', missing: [] };
  if (requirement.uxImpact !== 'admin-ui') return { ok: false, missing: ['declare_ux_impact'] };
  const fact = activeFact(snapshot, id);
  // I-254: the living prototype retired src/scenarios/. A v1 approval reviewed
  // a tree whose fingerprint can no longer be recomputed — grandfather the
  // fingerprint comparison instead of blocking forever on a refresh that can
  // never succeed; version and commit reachability still hold the approval.
  // An undeterminable scheme falls through to the inspect path, which reports
  // the underlying git failure through the usual missing buckets.
  let scheme = null;
  try { scheme = prototypeScheme({ cwd, ref }); } catch { /* surfaced by inspect below */ }
  if (!requirement.uxItemAcceptanceVersion && fact && fact.scheme !== 'v2-focus' && scheme === 'v2-focus') {
    const stale = fact.version !== requirement.version
      || !isAncestor(cwd, fact.approvedCommit, ref);
    return stale
      ? { ok: false, missing: ['refresh_ux_approval'], approval: fact }
      : {
        ok: true, missing: [], approval: fact, grandfathered: true,
        grandfatherReason: 'prototype restructured by I-254; v1 approval predates focus-scheme',
      };
  }
  let artifacts;
  try { artifacts = inspectUxArtifacts({ cwd, id, ref, requireFeedbackDefinitions: requirement.workflowVersion === 2 }); } catch (error) {
    return { ok: false, missing: ['create_ux_spec', 'create_ux_prototype'], detail: error.message };
  }
  if (!artifacts.ok) {
    // B-248: feedback-artifact failures carry their own FEEDBACK_* codes —
    // bucketing them under create_ux_spec/create_ux_prototype misdirected the
    // remediation toward the prototype instead of FEEDBACK.json.
    const feedbackMissing = artifacts.missing.some((item) => /^FEEDBACK[A-Z_]*:/.test(item));
    const specMissing = artifacts.missing.some((item) => /UX_SPEC|chapter/.test(item));
    const prototypeMissing = artifacts.missing.some((item) => !/UX_SPEC|chapter|^FEEDBACK[A-Z_]*:/.test(item));
    return {
      ok: false,
      missing: [
        feedbackMissing && 'prepare_feedback_artifacts',
        specMissing && 'create_ux_spec',
        prototypeMissing && 'create_ux_prototype',
      ].filter(Boolean),
      artifacts,
    };
  }
  try {
    inspectUxItemApprovalInput({ cwd, requirement, artifacts, existingApproval: fact });
  } catch (error) {
    return { ok: false, missing: ['prepare_ux_item_checklist'], detail: error.message, artifacts };
  }
  if (!fact) return { ok: false, missing: ['obtain_ux_approval'], artifacts };
  if (fact.version !== requirement.version || fact.fingerprint !== artifacts.fingerprint
    || !isAncestor(cwd, fact.approvedCommit, artifacts.commit)) {
    return { ok: false, missing: ['refresh_ux_approval'], artifacts, approval: fact };
  }
  return { ok: true, missing: [], artifacts, approval: fact };
}

export async function recordUxApproval({
  store, cwd, id, authorizedBy, instructionRef, session, env = {}, clock = () => new Date(),
}) {
  const safeId = assertRequirementId(id);
  if (disallowed(env)) throw new UxApprovalError('UX approval cannot be recorded from CI or automation', { code: 'UX_APPROVAL_DISALLOWED_IN_CI' });
  if (typeof authorizedBy !== 'string' || authorizedBy.trim().length < 2) {
    throw new UxApprovalError('the approving user is required', { code: 'MISSING_UX_APPROVER' });
  }
  if (typeof instructionRef !== 'string' || !/^user-message:[A-Za-z0-9._:-]{6,}$/.test(instructionRef)) {
    throw new UxApprovalError('reference a direct user message as user-message:<id>', { code: 'INVALID_UX_INSTRUCTION_REF' });
  }
  const localSession = knownSession(cwd, session);
  let artifacts;
  let fact;
  const result = await store.update({
    operation: `record UX approval for ${safeId}`,
    auditData: { kind: 'ux-approval', action: 'record', requirementId: safeId, authorizedBy, instructionRef, sessionId: localSession.sessionId },
    mutate(snapshot) {
      const requirementPath = `requirements/${safeId}.json`;
      if (!snapshot.has(requirementPath)) throw new UxApprovalError(`requirement ${safeId} is absent`, { code: 'REQUIREMENT_NOT_FOUND' });
      const requirement = snapshot.readJson(requirementPath);
      if (requirement.uxImpact !== 'admin-ui' || !requirement.version) {
        throw new UxApprovalError('requirement must declare admin-ui and have a version', { code: 'UX_APPROVAL_SCOPE_MISMATCH' });
      }
      artifacts = inspectUxArtifacts({ cwd, id: safeId, requireFeedbackDefinitions: requirement.workflowVersion === 2 });
      if (!artifacts.ok) throw new UxApprovalError('UX review artifacts are incomplete or uncommitted', {
        code: 'UX_ARTIFACTS_INVALID', data: { missing: artifacts.missing },
      });
      if (requirement.uxItemAcceptanceVersion === 1) {
        // New approvals, including amendments of bridged work, carry the
        // checklist inside the source covered by the user approval fingerprint.
        inspectUxItemApprovalInput({ cwd, requirement, artifacts });
      }
      if (!['req_confirmed', 'tech_design', 'in_dev', 'dev_deployed', 'testing', 'user_acceptance', 'test_passed', 'prod_planning', 'prod_deployed'].includes(requirement.lifecycle)) {
        throw new UxApprovalError('confirm the requirement before recording UX approval', { code: 'UX_APPROVAL_BEFORE_REQ_CONFIRMED' });
      }
      const branch = spawnSync('git', ['branch', '--show-current'], {
        cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
      }).stdout?.trim();
      if (requirement.branch && branch !== requirement.branch) {
        throw new UxApprovalError('checkout does not match the requirement branch', { code: 'UX_APPROVAL_BRANCH_MISMATCH' });
      }
      const acceptanceAttemptId = requirement.lifecycle === 'user_acceptance'
        ? frozenUxApprovalAttempt({ snapshot, cwd, requirement, branch, artifacts }) : null;
      fact = {
        schemaVersion: 1, requirementId: safeId, version: requirement.version,
        // I-254: approvals record the fingerprint scheme they were computed
        // with. Facts without a scheme are v1 (whole-prototype) approvals.
        scheme: artifacts.scheme === 'v2-focus' ? 'v2-focus' : 'v1-scenarios',
        ...(artifacts.scheme === 'v2-focus' ? { focusModules: artifacts.focusModules ?? [] } : {}),
        ...(acceptanceAttemptId ? { acceptanceAttemptId } : {}),
        authorizedBy: authorizedBy.trim(), instructionRef,
        authorizedAt: clock().toISOString(), approvedCommit: artifacts.commit,
        fingerprint: artifacts.fingerprint, specPath: artifacts.specPath,
        scenarioPaths: artifacts.scenarioPaths ?? [], actor: actor(localSession), revoked: false,
      };
      snapshot.writeJson(pathFor(safeId), fact);
      if (requirement.uxItemAcceptanceBridge || (requirement.acceptanceWorkflowVersion === 1 && !requirement.deliveryStartedAt)) {
        const { uxItemAcceptanceBridge, uxItemAcceptanceBridgeSha256, ...updated } = requirement;
        snapshot.writeJson(requirementPath, { ...updated, deliveryStartedAt: requirement.deliveryStartedAt ?? fact.authorizedAt });
      }
    },
  });
  return { ...fact, coordinationSha: result.sha, operationId: result.operationId };
}

export async function revokeUxApproval({
  store, cwd, id, reason, session, env = {}, clock = () => new Date(),
}) {
  const safeId = assertRequirementId(id);
  if (disallowed(env)) throw new UxApprovalError('UX approval cannot be revoked from CI or automation', { code: 'UX_APPROVAL_DISALLOWED_IN_CI' });
  if (typeof reason !== 'string' || reason.trim().length < 10 || /[\r\n]/.test(reason)) {
    throw new UxApprovalError('a single-line revoke reason of at least 10 characters is required', { code: 'INVALID_UX_REVOKE_REASON' });
  }
  const localSession = knownSession(cwd, session);
  let fact;
  const update = await store.update({
    operation: `revoke UX approval for ${safeId}`,
    auditData: { kind: 'ux-approval', action: 'revoke', requirementId: safeId, reason: reason.trim(), sessionId: localSession.sessionId },
    mutate(snapshot) {
      const prior = activeFact(snapshot, safeId);
      if (!prior) throw new UxApprovalError('no active UX approval', { code: 'UX_APPROVAL_NOT_FOUND' });
      fact = { ...prior, revoked: true, revokedAt: clock().toISOString(), revokedBy: actor(localSession), revokeReason: reason.trim() };
      snapshot.writeJson(pathFor(safeId), fact);
    },
  });
  return { ...fact, coordinationSha: update.sha };
}
