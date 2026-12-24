import { snapshotDeletion, recordConfirmed } from './report.js';
import { setTimeout as delay } from 'node:timers/promises';

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
const BULK_AGE = 14 * DAY - 60 * 1000;
const isId = (v) => typeof v === 'string' && /^\d{17,20}$/.test(v);

export function validateConfig(c) {
  if (!c || !isId(c.triggerChannelId)) throw new Error('Configure triggerChannelId com o ID do canal.');
  if (c.logChannelId !== '' && !isId(c.logChannelId)) throw new Error('logChannelId deve ser um ID ou uma string vazia.');
  if (c.logChannelId === c.triggerChannelId) throw new Error('O canal de logs deve ser diferente do canal de acionamento.');
  if (!Number.isFinite(c.deletionHours) || c.deletionHours <= 0 || c.deletionHours > 8760)
    throw new Error('deletionHours deve ser maior que 0 e no máximo 8760 (um ano).');
  if (!Number.isFinite(c.timeoutDays) || c.timeoutDays <= 0 || c.timeoutDays > 28)
    throw new Error('timeoutDays deve ser maior que 0 e no máximo 28.');
  if (!['server', 'trigger'].includes(c.scope)) throw new Error('scope deve ser "server" ou "trigger".');
  if (typeof c.includeThreads !== 'boolean' || typeof c.dryRun !== 'boolean')
    throw new Error('includeThreads e dryRun devem ser true ou false.');
  if (!Array.isArray(c.excludedRoleIds) || !c.excludedRoleIds.every(isId))
    throw new Error('excludedRoleIds deve ser uma lista de IDs de cargos.');
  if (c.enabled !== undefined && typeof c.enabled !== 'boolean') throw new Error('enabled deve ser true ou false.');
  if (c.instantTimeout !== undefined && typeof c.instantTimeout !== 'boolean')
    throw new Error('instantTimeout deve ser true ou false.');
  if (c.logImages !== undefined && typeof c.logImages !== 'boolean')
    throw new Error('logImages deve ser true ou false.');
  if (c.maxImageMB !== undefined && (!Number.isInteger(c.maxImageMB) || c.maxImageMB < 1 || c.maxImageMB > 16))
    throw new Error('maxImageMB deve ser um inteiro de 1 a 16.');
  if (c.maxTotalImageMB !== undefined && (!Number.isInteger(c.maxTotalImageMB) || c.maxTotalImageMB < 1 || c.maxTotalImageMB > 256))
    throw new Error('maxTotalImageMB deve ser um inteiro de 1 a 256.');
  return c;
}

export function matches(message, authorId, cutoff) {
  return message.author?.id === authorId && message.createdTimestamp >= cutoff;
}

export function isUnknownMessage(error) {
  return Number(error?.code) === 10008;
}

// Busca somente as páginas necessárias. Não depende do cache ou da presença
// anterior do bot no servidor. O cursor é escolhido pela menor snowflake.
export async function scanChannel(channel, authorId, cutoff, visit) {
  let before;
  while (true) {
    const page = await channel.messages.fetch({ limit: 100, before, cache: false });
    if (!page.size) return;
    const messages = [...page.values()];
    const oldest = messages.reduce((a,b) => BigInt(a.id) < BigInt(b.id) ? a : b);
    await visit(messages.filter(m => matches(m, authorId, cutoff)));
    if (page.size < 100 || oldest.createdTimestamp < cutoff || before === oldest.id) return;
    before = oldest.id;
  }
}


// Discord.js já gerencia os rate limits da API. Faz até duas novas tentativas
// somente quando a falha parece temporária, sem insistir em falta de permissão.
export function isRetryable(error) {
  const status=Number(error?.status??error?.statusCode);
  if(status===429||status>=500&&status<=599) return true;
  const code=String(error?.code??error?.cause?.code??'');
  return ['ECONNRESET','ETIMEDOUT','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT'].includes(code)
    || ['AbortError','TimeoutError','FetchError'].includes(error?.name)
    || (error?.name==='TypeError'&&/fetch failed/i.test(error?.message??''));
}
export async function retryOperation(operation,stats,{wait=delay,maxRetries=2}={}) {
  for(let attempt=0;;attempt++){
    try {return await operation();}
    catch(error){
      if(attempt>=maxRetries||!isRetryable(error)) throw error;
      stats.retries=(stats.retries??0)+1;
      const hinted=Number(error?.retryAfter??0);
      await wait(Math.max(400*2**attempt,Math.min(30000,Number.isFinite(hinted)?hinted:0)));
    }
  }
}

// Inicia castigo e exclusão da mensagem acionadora imediatamente, sem esperar a fila.
export function startFastAction({applyTimeout,deleteTrigger,instantTimeout=true}) {
  const timeout = instantTimeout ? Promise.resolve().then(applyTimeout) : Promise.resolve(null);
  const deletion = Promise.resolve().then(deleteTrigger);
  return Promise.allSettled([timeout, deletion]);
}

export async function removeMessages(channel, messages, stats, dryRun) {
  messages = messages.filter(m => !stats.confirmedIds?.has(m.id));
  if(stats.foundIds){
    for(const m of messages) if(!stats.foundIds.has(m.id)){stats.foundIds.add(m.id);stats.found++;}
  }else stats.found+=messages.length;
  if (dryRun || !messages.length) return;

  const prepare = async m => {
    const snapshot = stats.report ? snapshotDeletion(channel,m) : null;
    let media = null;
    if(stats.media) {
      try { media=await stats.media.prepare(channel,m); }
      catch(error) {
        stats.errors.push('Falha ao preparar os anexos da mensagem '+m.id);
        media={files:[],notes:['Não foi possível preparar os anexos']};
      }
    }
    return {m,snapshot,media};
  };
  const accept = prepared => {
    stats.deleted++;
    stats.confirmedIds?.add(prepared.m.id);
    if(stats.failedIds?.delete(prepared.m.id)) stats.failed--;
    if(stats.media) stats.media.commit(prepared.media);
    if(prepared.snapshot!==null) {
      const extra = prepared.media
        ? [
            ...(prepared.media.files.length ? ['Imagens copiadas: '+prepared.media.files.map(f=>f.name).join(', ')] : []),
            ...prepared.media.notes.map(note=>'Imagem não copiada: '+note),
          ].join('\n') : '';
      return prepared.snapshot+(extra?'\n'+extra:'');
    }
    return null;
  };
  const discard = async prepared => {
    if(stats.media) await stats.media.discard(prepared.media);
  };

  const deleteOne = async prepared => {
    const {m}=prepared;
    try {
      await retryOperation(()=>m.delete(),stats);
    } catch (error) {
      if (!isUnknownMessage(error)) {
        if(!stats.failedIds||!stats.failedIds.has(m.id)) stats.failed++;
        stats.failedIds?.add(m.id);
        stats.errors.push(`#${channel.name}: falha ao excluir mensagem ${m.id}: ${error.message}`);
      }else if(stats.failedIds?.delete(m.id)) stats.failed--;
      await discard(prepared);
      return;
    }
    const record=accept(prepared);
    if(record!==null) await recordConfirmed(stats,[record]);
  };

  const recent = [], older = [];
  for (const m of messages) (Date.now() - m.createdTimestamp < BULK_AGE ? recent : older).push(m);

  // Preserva imagens antes de apagar. Mensagens sem anexos não precisam de download.
  if (recent.length > 1 && typeof channel.bulkDelete === 'function') {
    const prepared=[];
    // Três mensagens por vez limita a quantidade de downloads simultâneos.
    for(let i=0;i<recent.length;i+=3) {
      prepared.push(...await Promise.all(recent.slice(i,i+3).map(prepare)));
    }
    let result;
    try {
      result = await retryOperation(()=>channel.bulkDelete(recent.map(m => m.id), false),stats);
    } catch {
      for (const entry of prepared) await deleteOne(entry);
      result=null;
    }
    if(result) {
      const records=[];
      for(const entry of prepared) {
        if(result.has(entry.m.id)) {
          const record=accept(entry);
          if(record!==null) records.push(record);
        } else await discard(entry);
      }
      await recordConfirmed(stats,records);
    }
  } else {
    for (const m of recent) await deleteOne(await prepare(m));
  }
  for (const m of older) await deleteOne(await prepare(m));
}
