import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StateStore, checkReversal, atomicJson } from './state.js';
import { LogOutbox } from './outbox.js';
import { retryOperation, isRetryable, validateConfig } from './core.js';

async function temp(fn){
  const dir=await mkdtemp(join(tmpdir(),'mod-test-'));
  try{await fn(dir);} finally{await rm(dir,{recursive:true,force:true});}
}

test('estado persiste deduplicação, estatísticas e castigo após reinício',()=>temp(async dir=>{
  const path=join(dir,'state.json');
  const state=await StateStore.open(path);
  assert.ok(state.begin({id:'1',guildId:'100',userId:'200',channelId:'300',dryRun:false}));
  assert.equal(state.begin({id:'1',guildId:'100',userId:'200',channelId:'300',dryRun:false}),null);
  assert.equal(state.markSeen('2'),true);
  assert.equal(state.markSeen('2'),false);
  const until=Date.now()+60000;
  await state.setOutcome('1',{kind:'applied',until,previousUntil:null,text:'OK'});
  await state.setOutcome('1',{kind:'applied',until,previousUntil:null,text:'OK'});
  await state.complete('1',{deleted:12,failed:1,retries:2,media:{files:[{},{}]}});
  await state.complete('1',{deleted:12,failed:1,retries:2,media:{files:[{},{}]}});
  const reopened=await StateStore.open(path);
  assert.equal(reopened.seen('2'),true);
  assert.equal(reopened.active('100','200',until).id,'1');
  assert.equal(reopened.active('100','200',until+5000),null);
  const s=reopened.summary('100');
  assert.equal(s.cases,1);
  assert.equal(s.punishments,1);
  assert.equal(s.deleted,12);
  assert.equal(s.failed,1);
  assert.equal(s.retries,2);
  assert.equal(s.images,2);
  assert.equal(s.active,1);
  assert.equal(s.unfinished,0);
  await reopened.revoke('1',{moderatorId:'900'});
  await reopened.revoke('1',{moderatorId:'900'});
  assert.equal(reopened.summary('100').reversals,1);
  assert.equal(reopened.active('100','200',until),null);
}));

test('botão só pode remover o castigo do próprio caso e preserva o anterior',()=>{
  const now=Date.now(),until=now+100000;
  const c={outcome:{kind:'applied',until,previousUntil:now+60000}};
  assert.equal(checkReversal(c,until,now).restoreUntil,now+60000);
  assert.equal(checkReversal(c,until+15000,now).ok,false);
  assert.equal(checkReversal(c,until+1,now).ok,false);
  assert.equal(checkReversal(c,null,now).ok,false);
  assert.equal(checkReversal({...c,revokedAt:now},until,now).ok,false);
  assert.equal(checkReversal({outcome:{kind:'existing'}},until,now).ok,false);
  assert.equal(checkReversal({...c,outcome:{...c.outcome,previousUntil:now-1000}},until,now).restoreUntil,null);
});

test('fila guarda arquivos se o Discord falhar e recupera só itens restantes após reinício',()=>temp(async dir=>{
  const root=join(dir,'outbox'),source=join(dir,'original.txt');
  await writeFile(source,'evidência de teste');
  let first=0;
  const sent=[];
  const outbox=new LogOutbox(root,async(guildId,channelId,payload)=>{
    assert.equal(guildId,'100');assert.equal(channelId,'300');
    if(++first===2) throw Object.assign(Error('falha de conexão'),{status:503});
    sent.push(payload.content);
  });
  await outbox.enqueue({caseId:'123',guildId:'100',channelId:'300',items:[
    {payload:{content:'resumo'},files:[]},
    {payload:{content:'arquivo'},files:[{path:source,name:'evidencia.txt'}]},
  ]});
  await rm(source);
  const a=await outbox.flush({force:true});
  assert.equal(a.pending,1);assert.equal(a.failed,1);assert.deepEqual(sent,['resumo']);
  const reopened=new LogOutbox(root,async(guildId,channelId,payload)=>{
    assert.equal(guildId,'100');assert.equal(channelId,'400');
    assert.equal(payload.files[0].name,'evidencia.txt');
    assert.equal(await readFile(payload.files[0].attachment,'utf8'),'evidência de teste');
    sent.push(payload.content);
  });
  assert.equal(await reopened.count('100'),1);
  const b=await reopened.flush({guildId:'100',force:true,channelId:'400'});
  assert.equal(b.delivered,1);assert.equal(b.pending,0);
  assert.deepEqual(sent,['resumo','arquivo']);
}));

test('tentativas de exclusão limitam falhas transitórias e não insistem em permissão',async()=>{
  const stats={retries:0};
  let calls=0;const waits=[];
  const result=await retryOperation(async()=>{
    calls++;
    if(calls<3) throw Object.assign(Error('indisponível'),{status:503});
    return 'ok';
  },stats,{wait:async ms=>waits.push(ms)});
  assert.equal(result,'ok');assert.equal(calls,3);assert.equal(stats.retries,2);
  assert.deepEqual(waits,[400,800]);
  assert.equal(isRetryable({code:50013,status:403}),false);
  let permanent=0;
  await assert.rejects(retryOperation(async()=>{permanent++;throw Object.assign(Error('sem permissão'),{status:403});},stats,{wait:async()=>{}}));
  assert.equal(permanent,1);
});

test('configuração atualizada pode ser salva atomicamente e lida após reinício',()=>temp(async dir=>{
  const c={triggerChannelId:'123456789012345678',logChannelId:'',deletionHours:24,timeoutDays:7,scope:'server',includeThreads:true,excludedRoleIds:[],dryRun:false,enabled:false};
  const path=join(dir,'config.json');
  await atomicJson(path,validateConfig(c));
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),c);
  assert.throws(()=>validateConfig({...c,enabled:'false'}));
}));

import { removeMessages } from './core.js';
test('revisitas não duplicam contagem e sucesso posterior corrige falhas',async()=>{
  const stats={found:0,deleted:0,failed:0,errors:[],confirmedIds:new Set(),foundIds:new Set(),failedIds:new Set()};
  let failures=true;
  const m={id:'123',createdTimestamp:Date.now(),delete:async()=>{if(failures)throw Object.assign(Error('permissão'),{status:403});}};
  const channel={name:'geral'};
  await removeMessages(channel,[m],stats,false);
  await removeMessages(channel,[m],stats,false);
  assert.equal(stats.found,1);assert.equal(stats.failed,1);
  failures=false;
  await removeMessages(channel,[m],stats,false);
  assert.equal(stats.deleted,1);assert.equal(stats.failed,0);
  await removeMessages(channel,[m],stats,false);
  assert.equal(stats.found,1);assert.equal(stats.deleted,1);
});
