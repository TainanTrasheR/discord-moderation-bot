import { mkdir, readdir, readFile, copyFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson } from './state.js';

const validId=id=>typeof id==='string'&&/^\d{1,25}$/.test(id);

export class LogOutbox {
  constructor(root,send) {
    this.root=root;
    this.send=send;
    this.queue=Promise.resolve();
  }
  async enqueue({caseId,guildId,channelId,items}) {
    if(!validId(caseId)||!validId(guildId)||!validId(channelId)) throw Error('ID de relatório inválido.');
    await mkdir(this.root,{recursive:true});
    const destination=join(this.root,caseId);
    try { await stat(join(destination,'manifest.json'));return; }
    catch(error){ if(error.code!=='ENOENT') throw error; }
    const stage=join(this.root,'.stage-'+caseId+'-'+randomUUID());
    await mkdir(stage,{recursive:true,mode:0o700});
    try {
      const manifest={caseId,guildId,channelId,createdAt:Date.now(),attempts:0,nextRetryAt:0,items:[]};
      for(const [index,item] of items.entries()) {
        const files=[];
        for(const [i,file] of (item.files??[]).entries()) {
          const localName=`arquivo-${index}-${i}`;
          await copyFile(file.path,join(stage,localName));
          files.push({localName,name:file.name});
        }
        manifest.items.push({payload:item.payload,files,sent:false});
      }
      await atomicJson(join(stage,'manifest.json'),manifest);
      await rename(stage,destination);
    } finally { await rm(stage,{recursive:true,force:true}).catch(()=>{}); }
  }
  async manifests() {
    let dirs;
    try {dirs=await readdir(this.root,{withFileTypes:true});}
    catch(error){if(error.code==='ENOENT') return [];throw error;}
    const out=[];
    for(const dir of dirs) {
      if(!dir.isDirectory()||!validId(dir.name)) continue;
      try {
        const path=join(this.root,dir.name,'manifest.json');
        const manifest=JSON.parse(await readFile(path,'utf8'));
        if(manifest.caseId===dir.name&&Array.isArray(manifest.items)) out.push({path,dir:join(this.root,dir.name),manifest});
      } catch(error){console.error('Relatório pendente inválido:',dir.name,error.message);}
    }
    return out;
  }
  async count(guildId) {
    return (await this.manifests()).filter(e=>!guildId||e.manifest.guildId===guildId).length;
  }
  flush(options={}) {
    const task=this.queue.catch(()=>{}).then(()=>this._flush(options));
    this.queue=task;
    return task;
  }
  async _flush({guildId=null,caseId=null,force=false,channelId=null}={}) {
    let delivered=0, failed=0, deferred=0;
    for(const entry of await this.manifests()) {
      const m=entry.manifest;
      if((guildId&&m.guildId!==guildId)||(caseId&&m.caseId!==caseId)) continue;
      if(!force&&m.nextRetryAt>Date.now()) {deferred++;continue;}
      if(channelId){m.channelId=channelId;await atomicJson(entry.path,m);}
      try {
        for(const item of m.items) {
          if(item.sent) continue;
          const files=item.files.map(file=>({attachment:join(entry.dir,file.localName),name:file.name}));
          await this.send(m.guildId,m.channelId,{...item.payload,...(files.length?{files}:{}),allowedMentions:{parse:[]}});
          item.sent=true;
          await atomicJson(entry.path,m);
        }
        await rm(entry.dir,{recursive:true,force:true});
        delivered++;
      } catch(error) {
        m.attempts++;
        m.nextRetryAt=Date.now()+Math.min(3600000,120000*2**Math.min(m.attempts-1,5));
        // Não registra conteúdo do relatório nem URLs de anexos no console/manifesto.
        m.lastError=String(error.code??error.status??error.name??'erro');
        await atomicJson(entry.path,m).catch(e=>console.error('Falha ao salvar fila de logs:',e.message));
        console.warn('Relatório do caso '+m.caseId+' mantido para nova tentativa ('+m.lastError+').');
        failed++;
      }
    }
    return {delivered,failed,deferred,pending:await this.count(guildId)};
  }
}
