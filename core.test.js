import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, scanChannel, matches, removeMessages, DAY } from './core.js';

const base = {triggerChannelId:'123456789012345678', logChannelId:'', deletionHours:24, timeoutDays:7, scope:'server',includeThreads:true, excludedRoleIds:[],dryRun:true};
test('configuração inicial e limites', () => {
  assert.equal(validateConfig(base).timeoutDays, 7);
  assert.throws(() => validateConfig({...base, timeoutDays:29}));
  assert.throws(() => validateConfig({...base, triggerChannelId:'abc'}));
  assert.throws(() => validateConfig({...base, scope:'outro'}));
});
test('filtra somente o autor e o intervalo', () => {
  assert.equal(matches({author:{id:'alvo'},createdTimestamp:20},'alvo',20),true);
  assert.equal(matches({author:{id:'outro'},createdTimestamp:30},'alvo',20),false);
  assert.equal(matches({author:{id:'alvo'},createdTimestamp:19},'alvo',20),false);
});
test('pagina histórico completo e para ao cruzar o limite', async () => {
  let calls=0; const out=[];
  const items = Array.from({length:230},(_,i)=>({id:String(1000-i), createdTimestamp:1000-i,author:{id:i%2?'outro':'alvo'}}));
  const channel={messages:{fetch:async ({before})=>{
    calls++; const start=before?items.findIndex(m=>m.id===before)+1:0;
    return new Map(items.slice(start,start+100).map(m=>[m.id,m]));
  }}};
  await scanChannel(channel,'alvo',850,async m=>out.push(...m));
  assert.equal(calls,2); assert.equal(out.length,76);
  assert.ok(out.every(m=>m.author.id==='alvo'&&m.createdTimestamp>=850));
});
test('simulação, exclusão em lote e mensagens antigas', async () => {
  const stats={found:0,deleted:0,failed:0,errors:[]};
  let individual=0, bulk=0;
  const message=(id,age)=>({id,createdTimestamp:Date.now()-age,delete:async()=>{individual++;}});
  const messages=[message('1',100),message('2',200),message('3',15*DAY)];
  const channel={name:'teste',bulkDelete:async ids=>{bulk++;return new Map(ids.map(id=>[id,{}]));}};
  await removeMessages(channel,messages,stats,true);
  assert.equal(stats.found,3);assert.equal(individual+bulk,0);
  await removeMessages(channel,messages,stats,false);
  assert.equal(stats.deleted,3);assert.equal(individual,1);assert.equal(bulk,1);
});
test('falha em lote usa exclusão individual', async () => {
  const stats={found:0,deleted:0,failed:0,errors:[]};
  const msgs=['1','2'].map(id=>({id,createdTimestamp:Date.now(),delete:async()=>{}}));
  await removeMessages({name:'teste',bulkDelete:async()=>{throw Error('falhou');}},msgs,stats,false);
  assert.equal(stats.deleted,2);assert.equal(stats.failed,0);
});

import { readFile } from 'node:fs/promises';
import { DeletionReport, snapshotDeletion } from './report.js';

function loggedMessage(id, content, deleteFn = async () => {}) {
  return {
    id, content, createdTimestamp: Date.now(), author: { id: '123456', tag: 'usuarioTeste' },
    attachments: new Map([['1', { name: 'imagem.png' }]]),
    stickers: new Map(), delete: deleteFn,
  };
}

test('registra só IDs excluídos no lote, preservando texto, canal e anexo', async () => {
  const report = new DeletionReport();
  const stats = { found: 0, deleted: 0, failed: 0, errors: [], report };
  const messages = [loggedMessage('1', 'texto original\nsegunda linha'),loggedMessage('2','ignorar')];
  const channel = { id: '789', name: 'geral', bulkDelete: async () => {
    messages[0].content = '';
    return new Map([['1', {}]]);
  }};
  try {
    await removeMessages(channel, messages, stats, false);
    assert.equal(report.count, 1);
    assert.equal(stats.deleted, 1);
    const log = await readFile(report.parts[0].path, 'utf8');
    assert.match(log, /#geral/);
    assert.match(log, /texto original/);
    assert.match(log, /segunda linha/);
    assert.match(log, /imagem\.png/);
    assert.doesNotMatch(log, /ignorar/);
  } finally { await report.clean(); }
});

test('exclusão individual registra sucesso, não falha ou simulação', async () => {
  const report = new DeletionReport();
  const stats = { found: 0, deleted: 0, failed: 0, errors: [], report };
  const channel = { id: '789',name: 'geral' };
  const ok = loggedMessage('1','registro correto');
  const error = loggedMessage('2','erro sem registro', async () => { throw Error('sem permissão'); });
  try {
    await removeMessages(channel,[ok,error],stats,true);
    assert.equal(report.count,0);
    await removeMessages(channel,[ok,error],stats,false);
    assert.equal(report.count,1);
    assert.equal(stats.failed,1);
    assert.match(await readFile(report.parts[0].path,'utf8'),/registro correto/);
  } finally { await report.clean(); }
});

test('relatório divide partes sem perder conteúdo', async () => {
  const report = new DeletionReport(20);
  try {
    await report.append(['primeiro registro','segundo registro','terceiro registro']);
    assert.equal(report.parts.length,3);
    assert.equal(report.count,3);
    const content = (await Promise.all(report.parts.map(p=>readFile(p.path,'utf8')))).join('');
    assert.match(content,/primeiro registro/);
    assert.match(content,/segundo registro/);
    assert.match(content,/terceiro registro/);
  } finally { await report.clean(); }
});

test('falha de registro não duplica exclusões após lote', async () => {
  const stats = { found: 0, deleted: 0, failed: 0, errors: [], report: {
    append: async () => { throw Error('disco indisponível'); }
  }};
  let extras = 0;
  const messages = ['1','2'].map(id=>loggedMessage(id,'teste',async()=>{extras++;}));
  const channel = { id:'c',name:'geral',bulkDelete:async ids=>new Map(ids.map(id=>[id,{}])) };
  await removeMessages(channel,messages,stats,false);
  assert.equal(stats.deleted,2);
  assert.equal(extras,0);
  assert.equal(stats.errors.length,1);
});

import { startFastAction } from './core.js';
import { ImageArchive } from './media.js';

test('timeout e exclusão da mensagem acionadora iniciam em paralelo', async () => {
  const started=[];
  let resolveTimeout,resolveDeletion;
  const timeoutGate=new Promise(r=>resolveTimeout=r);
  const deleteGate=new Promise(r=>resolveDeletion=r);
  const action=startFastAction({
    applyTimeout:()=>{started.push('castigo');return timeoutGate;},
    deleteTrigger:()=>{started.push('exclusão');return deleteGate;},
  });
  await Promise.resolve();
  assert.deepEqual(started,['castigo','exclusão']);
  resolveTimeout('aplicado');resolveDeletion();
  const [timeout,deletion]=await action;
  assert.equal(timeout.value,'aplicado');
  assert.equal(deletion.status,'fulfilled');
});

test('modo antigo não começa timeout antes da limpeza',async()=>{
  let timeout=false, deleted=false;
  await startFastAction({instantTimeout:false,applyTimeout:()=>{timeout=true;},deleteTrigger:()=>{deleted=true;}});
  assert.equal(timeout,false); assert.equal(deleted,true);
});

test('imagens são baixadas antes da exclusão e só confirmadas depois do sucesso', async () => {
  const content=Buffer.from([137,80,78,71,13,10,26,10]);
  const media=new ImageArchive({fetchImpl:async()=>new Response(content,{headers:{'content-type':'image/png','content-length':String(content.length)}})});
  const report=new DeletionReport();
  const channel={id:'123',name:'geral'};
  const msg=loggedMessage('1','imagem');
  msg.attachments=new Map([['a',{name:'teste.png',contentType:'image/png',size:content.length,url:'https://cdn.discordapp.com/attachments/a/b/teste.png'}]]);
  msg.delete=async()=>{
    assert.equal(media.files.length,0);
    assert.equal(media.reservedFiles,1);
    msg.attachments.clear();
  };
  const stats={found:0,deleted:0,failed:0,errors:[],media,report,confirmedIds:new Set()};
  try {
    await removeMessages(channel,[msg],stats,false);
    assert.equal(stats.deleted,1);
    assert.equal(media.files.length,1);
    assert.deepEqual(await readFile(media.files[0].path),content);
    assert.match(await readFile(report.parts[0].path,'utf8'),/Imagens copiadas: teste.png/);
    await removeMessages(channel,[msg],stats,false);
    assert.equal(stats.deleted,1);
  } finally {await report.clean(); await media.clean();}
});

test('imagem de mensagem não excluída é descartada',async()=>{
  const media=new ImageArchive({fetchImpl:async()=>new Response(new Uint8Array([1,2,3]),{headers:{'content-type':'image/png'}})});
  const msg=loggedMessage('1','falha',async()=>{throw Error('sem permissão')});
  msg.attachments=new Map([['a',{name:'img.png',contentType:'image/png',size:3,url:'https://cdn.discordapp.com/attachments/a/b/img.png'}]]);
  const stats={found:0,deleted:0,failed:0,errors:[],media};
  try {
    await removeMessages({id:'c',name:'geral'},[msg],stats,false);
    assert.equal(stats.deleted,0);
    assert.equal(media.files.length,0);
    assert.equal(media.reservedBytes,0);
  } finally {await media.clean();}
});

test('download rejeitado não impede apagar a mensagem',async()=>{
  const media=new ImageArchive({fetchImpl:async()=>{throw Error('CDN falhou');}});
  const msg=loggedMessage('1','imagem');
  msg.attachments=new Map([['a',{name:'img.png',contentType:'image/png',size:3,url:'https://cdn.discordapp.com/attachments/a/b/img.png'}]]);
  const stats={found:0,deleted:0,failed:0,errors:[],media};
  try {
    await removeMessages({id:'c',name:'geral'},[msg],stats,false);
    assert.equal(stats.deleted,1);
    assert.equal(media.files.length,0);
    assert.equal(media.skipped,1);
  } finally {await media.clean();}
});
