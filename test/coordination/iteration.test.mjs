import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../lib/coordination/cli.mjs';
import { createGitFixture, createMemoryIo, runGit } from './fixtures.mjs';
import { initializeSession } from '../../lib/coordination/worktrees.mjs';
import { GitCoordinationStore } from '../../lib/coordination/git-store.mjs';
import { milestones, iterationContext } from '../../lib/coordination/iteration.mjs';
import { recordPhaseEvent } from '../../lib/coordination/telemetry.mjs';
import { repositoryDeliveryProgress } from '../../lib/coordination/delivery-plan.mjs';

test('milestones preserve the latest pass after rework and collapse closed rows', () => {
  const [v] = milestones([{ id: 'I-001', version:'v1.0.0', lifecycle:'done' },
    { id: 'I-002', version:'v1.0.0', lifecycle:'testing', lifecycleHistory:[{to:'testing',at:'old'},{to:'testing',at:'new'}] }]);
  assert.equal(v.closed, 1);
  assert.deepEqual(v.active[0].reached, [{ state:'testing', at:'new' }]);
});

test('project context is optional, scoped to the current stage and rejects escapes', t => {
  const {clientA:cwd} = createGitFixture(t);
  const requirement = {title:'Example', lifecycle:'testing', resources:{files:['apps/web/a.ts']}};
  const config = {skills:{frontend:'README.md'}, rules:[{paths:['apps/web/'], stages:['testing'], skills:['frontend']}]};
  assert.equal(iterationContext({cwd,requirement}),null);
  assert.deepEqual(iterationContext({cwd,requirement,config}).skills,['README.md']);
  assert.deepEqual(iterationContext({cwd,requirement:{...requirement,lifecycle:'in_dev'},config}).skills,[]);
  config.skills.frontend='../untrusted.md';
  assert.ok(iterationContext({cwd,requirement,config}).warning);
});

test('delivery reads actual telemetry and counts overlapping time once', t => {
  const { clientA:cwd }=createGitFixture(t);
  const at=n=>new Date(Date.UTC(2026,1,1,0,n)).toISOString();
  for(const [phase,a,b] of [['dev_queue',0,10],['execution',5,15],['rework',12,16],['human_wait',16,18]]) {
    recordPhaseEvent({cwd,requirementId:'I-002',phase,startedAt:at(a),endedAt:at(b)});
  }
  const result=repositoryDeliveryProgress({cwd,snapshot:{has:()=>false},requirement:{id:'I-002',deliveryStartedAt:at(0)},clock:()=>new Date(at(20))});
  assert.deepEqual(result.breakdown,{executionMinutes:7,queueMinutes:5,reworkMinutes:4,humanWaitMinutes:2,unattributedMinutes:2});
  assert.throws(()=>recordPhaseEvent({cwd,requirementId:'I-002',phase:'rework',startedAt:at(5),endedAt:at(4)}));
});

test('retitle audits only the target title and keeps lifecycle, version and sibling rows', async t => {
  const {clientA:cwd,tempRoot}=createGitFixture(t);
  const store=new GitCoordinationStore({cwd,tempRoot,branch:'coordination',remote:'origin'});
  await store.initialize({fromBacklog:'BACKLOG.md'});
  const branch='feature/I-002/example';
  runGit(cwd,['switch','-c',branch]);
  const path=join(cwd,'BACKLOG.md');
  const before='| I-001 | fixture |\n| I-002 | original | 否 | 🔨 In Dev | v0.1.1 | notes |\n';
  writeFileSync(path,before);
  runGit(cwd,['commit','-am','test: fixture']);
  await store.update({operation:'seed test',mutate(s){ s.writeJson('requirements/I-002.json',{id:'I-002',title:'original',branch,lifecycle:'in_dev',version:'v0.1.1'}); }});
  const session=initializeSession({cwd,agent:'test',user:'test',host:'test'});
  const env={COORD_CWD:cwd,COORD_TEMP_ROOT:tempRoot,COORD_SESSION_ID:session.sessionId};
  const call=async title=>{
    const mem=createMemoryIo();
    return main(['requirement','retitle','I-002','--title',title,'--reason','expanded scope','--json'],{...mem.io,env});
  };
  assert.notEqual(await call('inject | cell'),0);
  assert.equal(await call('updated'),0);
  assert.equal(await call('updated'),0);
  assert.equal(readFileSync(path,'utf8'),before.replace('original','updated'));
  const r=(await store.readSnapshot()).readJson('requirements/I-002.json');
  assert.equal(r.titleHistory.length,1);
  assert.equal(r.title,'updated');
  assert.equal(r.lifecycle,'in_dev');
});
