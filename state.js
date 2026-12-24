import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export async function atomicJson(path, value) {
  await mkdir(dirname(path), {recursive:true});
  const tmp=path+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(tmp,JSON.stringify(value,null,2),{encoding:'utf8',mode:0o600});
    await rename(tmp,path);
  } finally { await rm(tmp,{force:true}).catch(()=>{}); }
}
const defaultTotals=()=>({
  cases:0,simulations:0,punishments:0,reversals:0,deleted:0,failed:0,retries:0,images:0
});

export class StateStore {
  constructor(path,data) {
    this.path=path;
    this.data=data;
    this.queue=Promise.resolve();
  }
  static async open(path) {
    let data;
    try {
      data=JSON.parse(await readFile(path,'utf8'));
      if(data.version!==1||!data.cases||!data.totals||!data.seen) throw Error('Formato de dados inválido.');
    } catch(error) {
      if(error.code!=='ENOENT') throw new Error('Não foi possível abrir o histórico de moderação: '+error.message);
      data={version:1,startedAt:Date.now(),cases:{},totals:{},seen:{}};
    }
    return new StateStore(path,data);
  }
  save() {
    const snapshot=structuredClone(this.data);
    const task=this.queue.catch(()=>{}).then(()=>atomicJson(this.path,snapshot));
    this.queue=task;
    task.catch(error=>console.error('Falha ao salvar estado de moderação:',error.message));
    return task;
  }
  flush() { return this.queue; }
  totals(guildId) { return this.data.totals[guildId]??(this.data.totals[guildId]=defaultTotals()); }
  seen(id) { return Object.hasOwn(this.data.seen,id)||Object.hasOwn(this.data.cases,id); }
  markSeen(id,ts=Date.now()) {
    if(this.seen(id)) return false;
    this.data.seen[id]=ts;
    // Eventos antigos deixam de ocupar a lista de deduplicação; os IDs de casos
    // permanecem no histórico por segurança e para os botões.
    if(Object.keys(this.data.seen).length%100===0) {
      const oldest=Date.now()-7*86400000;
      for(const [key,value] of Object.entries(this.data.seen)) if(value<oldest) delete this.data.seen[key];
    }
    this.save();
    return true;
  }
  begin({id,guildId,userId,channelId,dryRun,createdAt=Date.now()}) {
    if(this.seen(id)) return null;
    const entry={id,guildId,userId,channelId,dryRun,createdAt,completed:false,
      outcome:null,revokedAt:null};
    this.data.seen[id]=createdAt;
    this.data.cases[id]=entry;
    const totals=this.totals(guildId);
    totals.cases++;
    if(dryRun) totals.simulations++;
    this.save();
    return entry;
  }
  get(id) { return this.data.cases[id]??null; }
  active(guildId,userId,currentUntil,now=Date.now()) {
    if(!currentUntil||currentUntil<=now) return null;
    return Object.values(this.data.cases).find(c=>c.guildId===guildId&&c.userId===userId&&
      c.outcome?.kind==='applied'&&!c.revokedAt&&c.outcome.until===currentUntil)??null;
  }
  setOutcome(id,outcome) {
    const entry=this.get(id);
    if(!entry) throw Error('Caso desconhecido.');
    if(entry.outcome?.kind==='applied') return this.queue;
    entry.outcome=outcome;
    if(outcome.kind==='applied') this.totals(entry.guildId).punishments++;
    return this.save();
  }
  complete(id, stats) {
    const entry=this.get(id);
    if(!entry||entry.completed) return this.queue;
    entry.completed=true;
    entry.finishedAt=Date.now();
    entry.stats={deleted:stats.deleted??0,failed:stats.failed??0,retries:stats.retries??0,images:stats.media?.files.length??0};
    const totals=this.totals(entry.guildId);
    for(const key of ['deleted','failed','retries','images']) totals[key]+=entry.stats[key];
    return this.save();
  }
  revoke(id,{moderatorId,restoredUntil=null}) {
    const entry=this.get(id);
    if(!entry||entry.revokedAt||entry.outcome?.kind!=='applied') return this.queue;
    entry.revokedAt=Date.now();
    entry.revokedBy=moderatorId;
    entry.restoredUntil=restoredUntil;
    this.totals(entry.guildId).reversals++;
    return this.save();
  }
  summary(guildId) {
    const now=Date.now();
    const cases=Object.values(this.data.cases).filter(c=>c.guildId===guildId);
    return {
      ...defaultTotals(),...this.totals(guildId),startedAt:this.data.startedAt,
      active:cases.filter(c=>!c.revokedAt&&c.outcome?.kind==='applied'&&c.outcome.until>now).length,
      unfinished:cases.filter(c=>!c.completed).length,
    };
  }
}

// Nunca remover um timeout posterior, de outro caso ou de outro moderador.
export function checkReversal(entry, currentUntil, now=Date.now()) {
  if(!entry||entry.outcome?.kind!=='applied') return {ok:false,reason:'Este caso não aplicou um castigo removível.'};
  if(entry.revokedAt) return {ok:false,reason:'O castigo deste caso já foi removido.'};
  if(!currentUntil||currentUntil<=now) return {ok:false,reason:'O membro já não está castigado.'};
  if(entry.outcome.until!==currentUntil) return {ok:false,reason:'O castigo atual não corresponde a este caso; não foi alterado.'};
  const previous=entry.outcome.previousUntil;
  return {ok:true,restoreUntil:previous&&previous>now?previous:null};
}
