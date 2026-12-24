import { mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;
const allowedExt = /\.(png|jpe?g|gif|webp|avif|bmp|tiff?)$/i;
const allowedType = /^image\/(png|jpeg|gif|webp|avif|bmp|tiff|x-ms-bmp)(?:;|$)/i;

export function isImage(attachment) {
  return allowedType.test(attachment.contentType ?? '') ||
    (!attachment.contentType && allowedExt.test(attachment.name ?? ''));
}

function safeName(attachment) {
  const original = String(attachment.name ?? 'imagem');
  let name = original.replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,100);
  if (!allowedExt.test(name)) {
    const suffix = ({'image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','image/avif':'avif','image/bmp':'bmp','image/tiff':'tiff'})[attachment.contentType] ?? 'png';
    name = (name || 'imagem') + '.' + suffix;
  }
  return name;
}

export class ImageArchive {
  constructor({maxImageMB=8,maxTotalImageMB=64,timeoutMs=5000,fetchImpl=globalThis.fetch}={}) {
    this.maxImageBytes=maxImageMB*MiB;
    this.maxTotalBytes=maxTotalImageMB*MiB;
    this.timeoutMs=timeoutMs;
    this.fetchImpl=fetchImpl;
    this.dirPromise=null;
    this.reservedBytes=0;
    this.reservedFiles=0;
    this.maxFiles=100;
    this.files=[];
    this.skipped=0;
  }
  async download(channel,message,attachment) {
    const name=safeName(attachment);
    const size=Number(attachment.size);
    const bytes=Number.isSafeInteger(size)&&size>0 ? size : this.maxImageBytes;
    if(bytes>this.maxImageBytes) throw new Error('arquivo acima do limite de tamanho configurado');
    if(this.reservedBytes+bytes>this.maxTotalBytes||this.reservedFiles>=this.maxFiles) throw new Error('limite total de imagens da punição atingido');
    const url=new URL(attachment.url);
    if(url.protocol!=='https:'||!['cdn.discordapp.com','media.discordapp.net'].includes(url.hostname)||!url.pathname.startsWith('/attachments/')) throw new Error('endereço do anexo não é um CDN permitido');
    this.reservedBytes+=bytes;
    this.reservedFiles++;
    let path;
    try {
      this.dirPromise??=mkdtemp(join(tmpdir(),'discord-mod-images-'));
      const dir=await this.dirPromise;
      path=join(dir,randomUUID()+'-'+name);
      const signal=AbortSignal.timeout(this.timeoutMs);
      const response=await this.fetchImpl(url.toString(),{signal,redirect:'error'});
      if(!response.ok||!response.body) throw new Error(`download recusado (HTTP ${response.status})`);
      const type=response.headers.get('content-type')??'';
      if(!allowedType.test(type)&&!type.startsWith('application/octet-stream')) throw new Error('tipo de arquivo não suportado');
      const declared=Number(response.headers.get('content-length'));
      if(declared>bytes) throw new Error('arquivo maior que o tamanho esperado');
      let received=0;
      const limit=new Transform({transform(chunk,_enc,callback){
        received+=chunk.length;
        if(received>bytes) return callback(new Error('arquivo maior que o tamanho esperado'));
        callback(null,chunk);
      }});
      await pipeline(Readable.fromWeb(response.body),limit,createWriteStream(path,{mode:0o600}),{signal});
      if(!received) throw new Error('imagem vazia');
      return {path,name,bytes,channelId:channel.id,channelName:channel.name,messageId:message.id,
        authorId:message.author?.id,createdTimestamp:message.createdTimestamp};
    } catch(error) {
      this.reservedBytes-=bytes;
      this.reservedFiles--;
      if(path) await rm(path,{force:true}).catch(()=>{});
      throw error;
    }
  }
  async prepare(channel,message) {
    const attachments=[...(message.attachments?.values()??[])].filter(isImage);
    // Todos os anexos desta mensagem iniciam juntos; os limites de tamanho e quantidade protegem a memória/disco.
    const results=await Promise.all(attachments.map(async attachment=>{
      try{return {file:await this.download(channel,message,attachment)};}
      catch(error){
        // Não grava links assinados nem detalhes de rede que possam conter credenciais.
        const why=error.name==='TimeoutError'||error.name==='AbortError'?'tempo limite de download':error.message;
        return {note:`${attachment.name??'imagem'}: ${String(why).slice(0,180)}`};
      }
    }));
    return {files:results.flatMap(r=>r.file?[r.file]:[]),notes:results.flatMap(r=>r.note?[r.note]:[])};
  }
  commit(prepared) {
    if(!prepared) return;
    this.files.push(...prepared.files);
    this.skipped+=prepared.notes.length;
  }
  async discard(prepared) {
    for(const file of prepared?.files??[]){
      this.reservedBytes-=file.bytes;
      this.reservedFiles--;
      await rm(file.path,{force:true}).catch(()=>{});
    }
  }
  async clean() {
    if(this.dirPromise) {
      const dir=await this.dirPromise.catch(()=>null);
      if(dir) await rm(dir,{recursive:true,force:true});
    }
  }
}
