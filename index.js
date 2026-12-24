import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  Client, Events, GatewayIntentBits, PermissionFlagsBits, ChannelType
} from 'discord.js';
import { HOUR, DAY, validateConfig, scanChannel, removeMessages, startFastAction } from './core.js';
import { DeletionReport } from './report.js';
import { ImageArchive } from './media.js';
import { StateStore, atomicJson } from './state.js';
import { LogOutbox } from './outbox.js';
import { createAdminHandler, registerCommands, removalButton } from './admin.js';

const configPath=fileURLToPath(new URL('./config.json',import.meta.url));
let config=validateConfig(JSON.parse(await readFile(configPath,'utf8')));
async function setConfig(next){
  validateConfig(next);
  await atomicJson(configPath,next);
  config=next;
}
const state=await StateStore.open(fileURLToPath(new URL('./data/state.json',import.meta.url)));
const token = process.env.DISCORD_TOKEN;
if (!token || token === 'COLE_O_TOKEN_AQUI') throw new Error('Configure o DISCORD_TOKEN no arquivo .env.');

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  allowedMentions: { parse: [] },
});

let targetGuildId=null;
async function sendLog(guildId,channelId,payload){
  if(channelId===config.triggerChannelId) throw Error('O destino de logs tornou-se o canal de detecção.');
  const channel=await client.channels.fetch(channelId);
  if(!channel?.isSendable()||channel.guildId!==guildId) throw Error('Canal de logs indisponível neste servidor.');
  return channel.send({...payload,allowedMentions:{parse:[]}});
}
const outbox=new LogOutbox(fileURLToPath(new URL('./data/outbox',import.meta.url)),sendLog);
const handleAdmin=createAdminHandler({state,outbox,getConfig:()=>config,setConfig,getGuildId:()=>targetGuildId});

const jobs = new Map();
const guildQueues = new Map();
const reason = 'Moderação automática: mensagem no canal de acionamento';

function note(stats, label, error) {
  const text = `${label}: ${error?.message || error}`;
  stats.errors.push(text);
  console.warn(text);
}

function canRead(parent, me) {
  return parent.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]);
}

async function discoverArchived(parent, type, cutoff, channels, stats) {
  let before;
  for (;;) {
    const result = await parent.threads.fetchArchived({
      type, fetchAll: type === 'private', limit: 100, before,
    }, false);
    if (result.threads.size === 0) return;
    let oldest = Infinity;
    let missingTimestamp = false;
    for (const thread of result.threads.values()) {
      if (thread.archiveTimestamp == null) {
        missingTimestamp = true;
        channels.set(thread.id, thread);
        continue;
      }
      oldest = Math.min(oldest, thread.archiveTimestamp);
      if (thread.archiveTimestamp >= cutoff) channels.set(thread.id, thread);
    }
    if (!result.hasMore) return;
    if (!missingTimestamp && oldest < cutoff) return;
    if (!Number.isFinite(oldest) || (before && oldest >= before.getTime())) {
      note(stats, `Tópicos arquivados de #${parent.name}`, 'paginação incompleta');
      return;
    }
    before = new Date(oldest);
  }
}

async function discoverChannels(message, me, cutoff, stats, cfg) {
  const channels = new Map([[message.channel.id, message.channel]]);
  if (cfg.scope === 'trigger') return channels;

  let base;
  try {
    base = await message.guild.channels.fetch();
  } catch (error) {
    note(stats, 'Falha ao listar canais', error);
    base = message.guild.channels.cache;
  }

  for (const channel of base.values()) {
    if (channel && channel.isTextBased() && channel.messages) channels.set(channel.id, channel);
  }

  if (!cfg.includeThreads) return channels;

  try {
    const active = await message.guild.channels.fetchActiveThreads(false);
    for (const thread of active.threads.values()) channels.set(thread.id, thread);
  } catch (error) {
    note(stats, 'Falha ao listar tópicos ativos', error);
    for (const thread of message.guild.channels.cache.values()) {
      if (thread.isThread()) channels.set(thread.id, thread);
    }
  }

  for (const parent of base.values()) {
    if (!parent?.threads) continue;
    if (!canRead(parent, me)) {
      note(stats, `Tópicos de #${parent.name}`, 'sem permissão de leitura');
      continue;
    }
    try {
      await discoverArchived(parent, 'public', cutoff, channels, stats);
    } catch (error) {
      note(stats, `Tópicos públicos arquivados de #${parent.name}`, error);
    }

    if (parent.type === ChannelType.GuildText) {
      if (!parent.permissionsFor(me)?.has(PermissionFlagsBits.ManageThreads)) {
        note(stats, `Tópicos privados arquivados de #${parent.name}`, 'é necessária a permissão Gerenciar tópicos');
        continue;
      }
      try {
        await discoverArchived(parent, 'private', cutoff, channels, stats);
      } catch (error) {
        note(stats, `Tópicos privados arquivados de #${parent.name}`, error);
      }
    }
  }
  return channels;
}

function logItems(message,stats,outcome,cfg,entry){
  const fmt=t=>t?`<t:${Math.floor(t/1000)}:F>`:'—';
  const color=cfg.dryRun?0xFEE75C:outcome.kind==='applied'?0xED4245:0xFEE75C;
  const details={
    title:cfg.dryRun?'Simulação de moderação':'Detecção automática de segurança',
    color,
    description:`Caso: \`${entry.id}\`
Usuário: <@${message.author.id}> (\`${message.author.id}\`)
Canal: <#${message.channel.id}>`,
    fields:[
      {name:'Castigo',value:outcome.text.slice(0,1000)},
      {name:'Período',value:`${cfg.deletionHours}h`,inline:true},
      {name:'Mensagens encontradas',value:String(stats.found),inline:true},
      {name:'Mensagens excluídas',value:String(stats.deleted),inline:true},
      {name:'Falhas de exclusão',value:String(stats.failed),inline:true},
      {name:'Novas tentativas',value:String(stats.retries??0),inline:true},
      {name:'Canais consultados',value:`${stats.scanned} | ignorados: ${stats.skipped}`,inline:true},
      ...(stats.report?[{name:'Registros no TXT',value:`${stats.report.count} / ${stats.deleted}`,inline:true}]:[]),
      ...(stats.media?[{name:'Imagens copiadas',value:`${stats.media.files.length} | não copiadas: ${stats.media.skipped}`,inline:true}]:[]),
      ...(outcome.until?[{name:'Até',value:fmt(outcome.until),inline:true}]:[]),
      ...(stats.errors.length?[{name:`Avisos e erros (${stats.errors.length})`,value:stats.errors.slice(0,5).map(e=>'- '+e.slice(0,140)).join('\n').slice(0,1000)}]:[]),
    ],
    timestamp:new Date().toISOString(),
    footer:{text:'Sistema de moderação automática • Relatório do caso'},
  };
  const items=[{payload:{embeds:[details],
    ...(outcome.kind==='applied'&&!entry.revokedAt?{components:removalButton(entry.id)}:{})},files:[]}];
  const parts=stats.report?.parts.filter(p=>p.bytes>0)??[];
  for(const [i,part] of parts.entries()){
    items.push({payload:{content:`📄 Caso ${entry.id} • Relatório ${i+1}/${parts.length}`},
      files:[{path:part.path,name:`mensagens-apagadas-${entry.id}-parte-${i+1}.txt`}]});
  }
  for(const file of stats.media?.files??[]){
    items.push({payload:{content:[
      `🖼️ Caso ${entry.id} • Imagem excluída`,
      `Usuário: ${file.authorId} | Canal: <#${file.channelId}>`,
      `Mensagem: ${file.messageId} | Enviada: ${fmt(file.createdTimestamp)}`,
    ].join('\n')},files:[{path:file.path,name:file.name}]});
  }
  return items;
}

async function publishLog(message,stats,outcome,cfg,entry){
  // Mantém um resumo no terminal, sem o conteúdo das mensagens excluídas.
  console.log(`Caso ${entry.id} | ${outcome.text} | ${stats.deleted} excluídas | ${stats.failed} falhas | ${stats.retries??0} novas tentativas`);
  if(!cfg.logChannelId) return true;
  const items=logItems(message,stats,outcome,cfg,entry);
  try {
    await outbox.enqueue({caseId:entry.id,guildId:entry.guildId,channelId:cfg.logChannelId,items});
  } catch(error) {
    console.error('Não foi possível gravar a fila de relatórios; tentando envio direto:',error.message);
    try {
      for(const item of items){
        await sendLog(entry.guildId,cfg.logChannelId,{...item.payload,
          ...(item.files.length?{files:item.files.map(f=>({attachment:f.path,name:f.name}))}:{})});
      }
      return true;
    } catch(err) {
      console.error('Envio direto falhou; os arquivos temporários não serão apagados:',err.message);
      return false;
    }
  }
  // Mesmo que o Discord esteja indisponível, a cópia persistente já existe.
  try{await outbox.flush({caseId:entry.id,force:true});}
  catch(error){console.error('Falha na tentativa de envio; relatório guardado:',error.message);}
  return true;
}

function createStats(cfg) {
  const logging = !cfg.dryRun && !!cfg.logChannelId;
  return {
    found: 0, deleted: 0, failed: 0, retries:0, scanned: 0, skipped: 0, errors: [],
    confirmedIds:new Set(),foundIds:new Set(),failedIds:new Set(),
    report: logging ? new DeletionReport() : null,
    media: logging && cfg.logImages!==false ? new ImageArchive({
      maxImageMB: cfg.maxImageMB ?? 8,
      maxTotalImageMB: cfg.maxTotalImageMB ?? 64,
    }) : null,
  };
}

// Usa o membro recebido no próprio evento; não espera a varredura.
async function applyTimeout(message,cfg,entry,stats) {
  let outcome;
  try {
    const member=message.member??await message.guild.members.fetch(message.author.id);
    const previousUntil=member.communicationDisabledUntilTimestamp??null;
    const active=state.active(entry.guildId,entry.userId,previousUntil);
    if(active) {
      outcome={kind:'existing',text:`Já castigado pelo caso ${active.id}; não prorrogado.`,until:active.outcome.until};
    } else if (!member.moderatable) {
      outcome={kind:'failed',text:'Falhou: cargo superior/igual ao bot, administrador, dono ou falta de permissão.'};
    } else {
      const until=Date.now()+Math.round(cfg.timeoutDays*DAY);
      if(previousUntil&&previousUntil>=until){
        outcome={kind:'existing',text:'Castigo anterior igual ou mais longo preservado.',until:previousUntil};
      } else {
        const updated=await member.disableCommunicationUntil(until,reason+` (caso ${entry.id})`);
        const actual=updated.communicationDisabledUntilTimestamp??until;
        outcome={kind:'applied',text:`Aplicado por ${cfg.timeoutDays} dia(s).`,until:actual,previousUntil};
        console.log(`Castigo aplicado ao usuário ${message.author.id} | caso ${entry.id}`);
      }
    }
  } catch(error){outcome={kind:'failed',text:'Falhou: '+error.message};}
  try{await state.setOutcome(entry.id,outcome);}catch(error){note(stats,'Persistência do castigo',error);}
  return outcome;
}

async function punish(message,pending,stats,initial,cfg,entry,key) {
  const cutoff = message.createdTimestamp - cfg.deletionHours * HOUR;
  let outcome=cfg.dryRun?{kind:'simulated',text:`Simulado: ${cfg.timeoutDays} dia(s).`}:{kind:'failed',text:'Castigo não aplicado.'};
  // A ação rápida já começou no evento, antes de a fila de limpeza ser consultada.
  if(initial) {
    const [timeout, deletion]=await initial;
    if(timeout.status==='fulfilled'&&timeout.value) outcome=timeout.value;
    if(timeout.status==='rejected') note(stats,'Falha no castigo imediato',timeout.reason);
    if(deletion.status==='rejected') note(stats,'Falha na exclusão imediata',deletion.reason);
  }
  try {
    const me = message.guild.members.me ?? await message.guild.members.fetchMe();
    const channels = await discoverChannels(message, me, cutoff, stats, cfg);
    // O canal que disparou a moderação é varrido por último.
    channels.delete(message.channel.id);
    channels.set(message.channel.id, message.channel);
    for (const channel of channels.values()) {
      if (!channel.isTextBased() || !channel.messages) continue;
      if (!canRead(channel, me) || (!cfg.dryRun && !channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageMessages))) {
        stats.skipped++;
        note(stats, `#${channel.name}`, 'sem permissão para ler ou excluir mensagens');
        continue;
      }
      try {
        await scanChannel(channel, message.author.id, cutoff, async items => {
          await removeMessages(channel, items, stats, cfg.dryRun);
        });
        stats.scanned++;
      } catch (error) {
        stats.skipped++;
        note(stats, `#${channel.name}`, error);
      }
    }
  } catch (error) {
    note(stats, 'Falha geral da limpeza', error);
  }

  // Revisa disparos adicionais que chegaram enquanto a API aplicava o castigo.
  if (!cfg.dryRun) {
    for (const extra of pending.values()) {
      if(stats.confirmedIds.has(extra.id)) continue;
      try {
        await removeMessages(extra.channel,[extra],stats,false);
      } catch(error) {
        note(stats,'Mensagem adicional no canal de acionamento',error);
      }
    }
  }

  if (cfg.dryRun) {
    try {
      const member = message.member ?? await message.guild.members.fetch(message.author.id);
      if (!member.moderatable) outcome.text+=' (Discord não permite punir este usuário).';
    } catch (error) { note(stats, 'Verificação do usuário', error); }
  } else if(cfg.instantTimeout===false) {
    // Compatibilidade com o modo antigo: aplica castigo somente após a limpeza.
    outcome=await applyTimeout(message,cfg,entry,stats);
  }
  try{await state.setOutcome(entry.id,outcome);}catch(error){note(stats,'Persistência do resultado',error);}
  try{await state.complete(entry.id,stats);}catch(error){note(stats,'Persistência das estatísticas',error);}
  // O caso deixa de aceitar eventos extras antes do envio de arquivos. Uma
  // próxima mensagem cria novo caso, mas não prorroga timeout já ativo.
  if(jobs.get(key)===pending) jobs.delete(key);
  let safeToClean=false;
  try {
    safeToClean=await publishLog(message,stats,outcome,cfg,entry);
  } finally {
    if(safeToClean) for (const archive of [stats.report,stats.media]) {
      if(!archive) continue;
      try { await archive.clean(); }
      catch(error){console.warn('Não foi possível limpar arquivos temporários:',error.message);}
    }
  }
}

client.once(Events.ClientReady, async ready => {
  console.log(`Bot online: ${ready.user.tag}`);
  console.log(`Modo: ${config.dryRun ? 'SIMULAÇÃO' : 'ATIVO'} | Período: ${config.deletionHours}h | Castigo: ${config.timeoutDays}d | Timeout imediato: ${config.instantTimeout!==false?'SIM':'NÃO'}`);
  try {
    const channel = await ready.channels.fetch(config.triggerChannelId);
    if (!channel?.isTextBased() || !channel.guildId) throw new Error('O ID não corresponde a um canal de mensagens do servidor.');
    targetGuildId=channel.guild.id;
    console.log(`Monitorando: ${channel.guild.name} / #${channel.name}`);
    try {
      await registerCommands(channel.guild);
      console.log('Comandos /configurar, /estatisticas e /recuperarlogs registrados.');
    } catch(error){console.error('Falha ao registrar comandos:',error.message);}
    if (config.logChannelId) {
      const log = await channel.guild.channels.fetch(config.logChannelId);
      const me = channel.guild.members.me ?? await channel.guild.members.fetchMe();
      if (!log?.isSendable() || !log.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks])) {
        console.warn('ATENÇÃO: confira as permissões Ver canal, Enviar mensagens, Inserir links e Anexar arquivos no canal de logs.');
      }
    } else {
      console.warn('O conteúdo das mensagens apagadas não será registrado sem logChannelId.');
    }
  } catch (error) {
    console.error('Canal de acionamento indisponível:', error.message);
  }
  outbox.flush().catch(error=>console.error('Fila de relatórios:',error.message));
  setInterval(()=>outbox.flush().catch(error=>console.error('Fila de relatórios:',error.message)),120000).unref();
});

client.on(Events.InteractionCreate,interaction=>{
  handleAdmin(interaction).catch(error=>console.warn('Interação:',error.message));
});

client.on(Events.MessageCreate, message => {
  if (!message.inGuild() || message.author.bot || message.webhookId || message.system) return;
  const cfg=structuredClone(config);
  if(cfg.enabled===false||message.channelId!==cfg.triggerChannelId) return;
  if(message.member?.roles.cache.some(role=>cfg.excludedRoleIds.includes(role.id))) return;
  if(state.seen(message.id)) return;

  const key = `${message.guildId}:${message.author.id}`;
  if(jobs.has(key)){
    if(state.markSeen(message.id,message.createdTimestamp)) jobs.get(key).set(message.id,message);
    return;
  }
  const entry=state.begin({id:message.id,guildId:message.guildId,userId:message.author.id,channelId:message.channelId,dryRun:cfg.dryRun,createdAt:message.createdTimestamp});
  if(!entry) return;
  const pending=new Map([[message.id,message]]);
  jobs.set(key,pending);
  const stats=createStats(cfg);

  // Não espera o histórico, nem a fila de outro usuário: castigo e remoção
  // da mensagem acionadora iniciam em paralelo assim que chega o evento.
  const initial=cfg.dryRun?null:startFastAction({
    applyTimeout:()=>applyTimeout(message,cfg,entry,stats),
    instantTimeout:cfg.instantTimeout!==false,
    deleteTrigger:()=>removeMessages(message.channel,[message],stats,false),
  });

  // A varredura histórica mantém a fila por servidor para não sobrecarregar a API.
  const previous = guildQueues.get(message.guildId) ?? Promise.resolve();
  const job = previous.catch(() => {}).then(() => punish(message,pending,stats,initial,cfg,entry,key))
    .catch(error => console.error('Erro no processamento da moderação:', error))
    .finally(() => {
      if(jobs.get(key)===pending) jobs.delete(key);
      if (guildQueues.get(message.guildId) === job) guildQueues.delete(message.guildId);
    });
  guildQueues.set(message.guildId, job);
});

client.on(Events.Error, error => console.error('Erro do cliente Discord:', error));
client.login(token).catch(error => {
  console.error('Falha no login. Verifique o token:', error.message);
  process.exitCode = 1;
  client.destroy();
});
