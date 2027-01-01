import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { assertEvidence } from '../src/evidence.ts';
import { requireTask, briefFile, claimTaskDir, saveTask, type Task } from '../src/tasks.ts';
import { cleanup, cli, makeHome } from './helpers.ts';

it('accepts only evidence for the accepted revision and every requested outcome', () => {
  const {dir,env} = makeHome();
  try {
    const id = 'sample', head = 'a'.repeat(40);
    claimTaskDir(id,env);
    saveTask({id, title: id, project: 'shop', agent: 'fake', cwd: dir, repo: null, worktree: null, branch: null, baseSha: null, mode:'direct-PR',prHead:head, status:'done', createdAt:new Date().toISOString(), updatedAt:new Date().toISOString(), runs:1, followUps:[], seen:true} as Task,env);
    mkdirSync(dirname(briefFile(id,env)),{recursive:true});
    writeFileSync(briefFile(id,env),'## Intent\n- [ ] user note\n## mate spec\n~~~~text\n- [ ] issue data\n~~~\n- [ ] still quoted\n~~~~\n- [ ] checkout\n- [ ] refund');
    const row = {criterion:'checkout',expected:'80',observed:'80',evidence:'checkout.spec.ts',status:'pass'};
    const submit = (criteria:unknown[],revision=head) => cli(env,['verify',id],JSON.stringify({head:revision,risk:'normal',criteria}));
    assert.match(submit([row]).err,/missing criterion/);
    assert.match(submit([row,row]).err,/duplicate/);
    const rows = [row,{...row,criterion:'refund'}];
    assert.match(submit(rows,'b'.repeat(40)).err,/revision/);
    assert.match(submit([{...row,observed:'password: "' + ['correct','horse','battery'].join('-') + '"'},rows[1]]).err,/Remove secrets/);
    assert.equal(submit(rows).code,0);
    const task = requireTask(id,env);
    assertEvidence(task,head,env);
    assert.throws(() => assertEvidence(task,'b'.repeat(40),env,true),/revision/);
    assert.match(cli({...env,MATE_TASK:id},['verify',id]).err,/crew member/);
    assert.match(submit([{...row,extra:'unexpected'}]).err,/Unexpected/);
    assert.match(submit([{...row,evidence:''}]).err,/evidence/);
    assert.match(submit([{...row,status:'blocked'},rows[1]]).err,/blocked/);
    assert.throws(() => assertEvidence(task,head,env,true),/blocked/);
    assert.equal(cli(env,['verify',id],JSON.stringify({head,risk:'high',criteria:rows})).code,0);
    assert.throws(() => assertEvidence(task,head,env),/explicit approval/);
    assertEvidence(task,head,env,true);
  } finally { cleanup(dir); }
});
