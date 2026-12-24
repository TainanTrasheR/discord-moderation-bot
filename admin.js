import { ChannelType, PermissionFlagsBits, SlashCommandBuilder, MessageFlags } from 'discord.js';
import { checkReversal } from './state.js';
import { validateConfig } from './core.js';

const mod=PermissionFlagsBits.ModerateMembers;
const admin=PermissionFlagsBits.Administrator;
const channels=[ChannelType.GuildText,ChannelType.GuildAnnouncement];
const fmt=(ts)=>ts?`<t:${Math.floor(ts/1000)}:F>`:'—';
const yes=value=>value?'Sim':'Não';
const hidden={flags:MessageFlags.Ephemeral};
const safe={allowedMentions:{parse:[]}};

export function removalButton(caseId,disabled=false) {
  return [{type:1,components:[{type:2,style:disabled?2:3,label:disabled?'Castigo removido':'Remover castigo',custom_id:'remover:'+caseId,disabled}]}];
}

export function commands() {
  const configuration=new SlashCommandBuilder().setName('configurar')
    .setDescription('Consultar ou alterar as configurações da moderação')
    .setDefaultMemberPermissions(admin)
    .addChannelOption(o=>o.setName('canal').setDescription('Único canal de detecção').addChannelTypes(...channels))
    .addChannelOption(o=>o.setName('logs').setDescription('Canal privado de logs').addChannelTypes(...channels))
    .addNumberOption(o=>o.setName('periodo_horas').setDescription('Quanto tempo de histórico apagar (horas)').setMinValue(0.01).setMaxValue(8760))
    .addNumberOption(o=>o.setName('castigo_dias').setDescription('Duração do castigo em dias').setMinValue(0.01).setMaxValue(28))
    .addStringOption(o=>o.setName('abrangencia').setDescription('Onde apagar as mensagens').addChoices({name:'Servidor inteiro',value:'server'},{name:'Apenas canal de detecção',value:'trigger'}))
    .addBooleanOption(o=>o.setName('ativado').setDescription('Ativar ou pausar a detecção automática'))
    .addBooleanOption(o=>o.setName('simulacao').setDescription('Simular sem excluir nem castigar'))
    .addBooleanOption(o=>o.setName('topicos').setDescription('Incluir tópicos na varredura'))
    .addBooleanOption(o=>o.setName('timeout_imediato').setDescription('Aplicar castigo antes da varredura'))
    .addBooleanOption(o=>o.setName('salvar_imagens').setDescription('Anexar imagens apagadas aos logs'))
    .addIntegerOption(o=>o.setName('limite_imagem_mb').setDescription('Limite de cada imagem em MiB').setMinValue(1).setMaxValue(16))
    .addIntegerOption(o=>o.setName('limite_total_mb').setDescription('Limite de imagens por caso em MiB').setMinValue(1).setMaxValue(256))
    .addRoleOption(o=>o.setName('adicionar_isencao').setDescription('Adicionar um cargo isento'))
    .addRoleOption(o=>o.setName('remover_isencao').setDescription('Remover um cargo isento'))
    .addBooleanOption(o=>o.setName('limpar_isencoes').setDescription('Remover todas as isenções'))
    .addBooleanOption(o=>o.setName('desativar_logs').setDescription('Desativar os logs no Discord'));
  const statistics=new SlashCommandBuilder().setName('estatisticas')
    .setDescription('Consultar as estatísticas da moderação').setDefaultMemberPermissions(mod);
  const recovery=new SlashCommandBuilder().setName('recuperarlogs')
    .setDescription('Reenviar relatórios pendentes de moderação').setDefaultMemberPermissions(admin)
    .addChannelOption(o=>o.setName('destino').setDescription('Canal privado alternativo para os relatórios pendentes').addChannelTypes(...channels));
  return [configuration,statistics,recovery];
}

export async function registerCommands(guild) {
  // Upsert apenas os comandos deste recurso sem substituir outros comandos do bot.
  for(const command of commands()) await guild.commands.create(command);
}

function configurationEmbed(c) {
  return {
    title:'Configurações da moderação',color:0x5865F2,
    fields:[
      {name:'Canal de detecção',value:`<#${c.triggerChannelId}>`,inline:true},
      {name:'Canal de logs',value:c.logChannelId?`<#${c.logChannelId}>`:'Desativado',inline:true},
      {name:'Sistema',value:c.enabled===false?'Pausado':c.dryRun?'Simulação':'Ativo',inline:true},
      {name:'Período',value:`${c.deletionHours} hora(s)`,inline:true},
      {name:'Castigo',value:`${c.timeoutDays} dia(s)`,inline:true},
      {name:'Abrangência',value:c.scope==='server'?'Servidor inteiro':'Canal de detecção',inline:true},
      {name:'Tópicos',value:yes(c.includeThreads),inline:true},
      {name:'Timeout imediato',value:yes(c.instantTimeout!==false),inline:true},
      {name:'Imagens nos logs',value:yes(c.logImages!==false),inline:true},
      {name:'Limites das imagens',value:`${c.maxImageMB??8} MiB por arquivo / ${c.maxTotalImageMB??64} MiB por caso`},
      {name:'Cargos isentos',value:c.excludedRoleIds.length?c.excludedRoleIds.map(id=>`<@&${id}>`).join(', ').slice(0,1000):'Nenhum'},
    ],
    footer:{text:'As alterações são salvas e valem para novos acionamentos.'}
  };
}
async function assertChannel(guild,id,permissions,label) {
  const channel=await guild.channels.fetch(id);
  const me=guild.members.me??await guild.members.fetchMe();
  if(!channel?.isTextBased()||!channel.messages||!channel.permissionsFor(me)?.has(permissions)) {
    throw Error(`${label}: o bot não tem as permissões necessárias nesse canal.`);
  }
  return channel;
}

export function createAdminHandler({state,outbox,getConfig,setConfig,getGuildId}) {
  let configQueue=Promise.resolve();
  const revoking=new Set();

  async function configure(i) {
    const work=async()=>{
      const c=structuredClone(getConfig());
      const old=JSON.stringify(c);
      const opts=i.options;
      const trigger=opts.getChannel('canal'),log=opts.getChannel('logs');
      if(trigger) c.triggerChannelId=trigger.id;
      if(log&&opts.getBoolean('desativar_logs')===true) throw Error('Não selecione um canal de logs e desative os logs ao mesmo tempo.');
      if(log) c.logChannelId=log.id;
      if(opts.getBoolean('desativar_logs')===true) c.logChannelId='';
      const values=[
        ['deletionHours',opts.getNumber('periodo_horas')],['timeoutDays',opts.getNumber('castigo_dias')],
        ['scope',opts.getString('abrangencia')],['enabled',opts.getBoolean('ativado')],
        ['dryRun',opts.getBoolean('simulacao')],['includeThreads',opts.getBoolean('topicos')],
        ['instantTimeout',opts.getBoolean('timeout_imediato')],['logImages',opts.getBoolean('salvar_imagens')],
        ['maxImageMB',opts.getInteger('limite_imagem_mb')],['maxTotalImageMB',opts.getInteger('limite_total_mb')],
      ];
      for(const [key,value] of values) if(value!==null&&value!==undefined) c[key]=value;
      if(opts.getBoolean('limpar_isencoes')===true) c.excludedRoleIds=[];
      const remove=opts.getRole('remover_isencao'),add=opts.getRole('adicionar_isencao');
      if(remove) c.excludedRoleIds=c.excludedRoleIds.filter(id=>id!==remove.id);
      if(add) {
        if(add.id===i.guildId) throw Error('O cargo @everyone não pode ser isento por engano.');
        c.excludedRoleIds=[...new Set([...c.excludedRoleIds,add.id])];
      }
      validateConfig(c);
      if(JSON.stringify(c)!==old){
        if(trigger||c.dryRun!==getConfig().dryRun){
          await assertChannel(i.guild,c.triggerChannelId,[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.ReadMessageHistory,
            ...(c.dryRun?[]:[PermissionFlagsBits.ManageMessages])],'Canal de detecção');
        }
        if(log) await assertChannel(i.guild,c.logChannelId,[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.AttachFiles,PermissionFlagsBits.EmbedLinks],'Canal de logs');
        await setConfig(c);
        console.log(`Configuração atualizada pelo moderador ${i.user.id}`);
        await i.editReply({content:'✅ Configurações atualizadas.',embeds:[configurationEmbed(c)],...safe});
      } else await i.editReply({embeds:[configurationEmbed(c)],...safe});
    };
    const task=configQueue.catch(()=>{}).then(work);
    configQueue=task;
    await task;
  }

  async function statistics(i) {
    const s=state.summary(i.guildId);
    const pending=await outbox.count(i.guildId);
    await i.editReply({embeds:[{
      title:'Estatísticas da moderação',color:0x5865F2,
      description:`Dados registrados desde ${fmt(s.startedAt)}.`,
      fields:[
        {name:'Acionamentos',value:String(s.cases),inline:true},
        {name:'Simulações',value:String(s.simulations),inline:true},
        {name:'Castigos aplicados',value:String(s.punishments),inline:true},
        {name:'Castigos removidos',value:String(s.reversals),inline:true},
        {name:'Castigos previstos ativos',value:String(s.active),inline:true},
        {name:'Mensagens excluídas',value:String(s.deleted),inline:true},
        {name:'Falhas de exclusão',value:String(s.failed),inline:true},
        {name:'Novas tentativas',value:String(s.retries),inline:true},
        {name:'Imagens copiadas',value:String(s.images),inline:true},
        {name:'Relatórios pendentes',value:String(pending),inline:true},
        {name:'Casos não concluídos',value:String(s.unfinished),inline:true},
      ],
      footer:{text:'Castigos ativos são uma estimativa do histórico do bot; mudanças externas podem não aparecer.'},
    }],...safe});
  }
  async function recover(i) {
    const channel=i.options.getChannel('destino');
    if(channel) {
      if(channel.id===getConfig().triggerChannelId) throw Error('Não use o canal de detecção para logs.');
      await assertChannel(i.guild,channel.id,[PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.AttachFiles,PermissionFlagsBits.EmbedLinks],'Canal alternativo');
    }
    const result=await outbox.flush({guildId:i.guildId,force:true,channelId:channel?.id??null});
    await i.editReply({content:`Relatórios entregues: **${result.delivered}** | Ainda pendentes: **${result.pending}**.`,...safe});
  }

  async function reverse(i) {
    const id=i.customId.slice('remover:'.length);
    const entry=state.get(id);
    if(!entry||entry.guildId!==i.guildId) throw Error('Caso não encontrado.');
    if(revoking.has(id)) throw Error('Este caso já está sendo processado.');
    revoking.add(id);
    try {
      const target=await i.guild.members.fetch({user:entry.userId,force:true});
      const actor=await i.guild.members.fetch({user:i.user.id,force:true});
      // Permissões e hierarquia são verificadas no momento do clique, não na criação do log.
      if(!actor.permissions.has(mod)||actor.id===target.id||
        (actor.id!==i.guild.ownerId&&actor.roles.highest.comparePositionTo(target.roles.highest)<=0)) {
        throw Error('Você não tem permissão ou hierarquia para remover este castigo.');
      }
      if(!target.moderatable) throw Error('O bot não possui permissão/hierarquia para moderar esse membro.');
      const decision=checkReversal(entry,target.communicationDisabledUntilTimestamp);
      if(!decision.ok) throw Error(decision.reason);
      await target.disableCommunicationUntil(decision.restoreUntil,`Reversão do caso ${id} por ${i.user.id}`);
      let saveFailed=false;
      try{await state.revoke(id,{moderatorId:i.user.id,restoredUntil:decision.restoreUntil});}catch{saveFailed=true;}
      try{await i.message.edit({components:removalButton(id,true)});}catch(error){console.warn('Não foi possível desativar botão:',error.message);}
      const restored=decision.restoreUntil?` O castigo anterior foi preservado até ${fmt(decision.restoreUntil)}.`:'';
      const audit={embeds:[{
        title:'Castigo removido',color:0x57F287,
        description:`Caso ${id}\nUsuário: <@${entry.userId}>\nModerador: <@${i.user.id}>${restored}`,
        timestamp:new Date().toISOString(),
      }],...safe};
      try {
        // O ID da interação é único, inclusive quando o relatório original
        // ainda está aguardando o envio de imagens.
        await outbox.enqueue({caseId:i.id,guildId:i.guildId,channelId:i.channelId,items:[{payload:audit,files:[]}]});
        await outbox.flush({caseId:i.id,force:true});
      }catch(error){
        console.warn('Não foi possível guardar o log de reversão:',error.message);
        try{await i.channel.send(audit);}catch{}
      }
      await i.editReply({content:`✅ Castigo deste caso removido.${restored}${saveFailed?' ⚠️ Não foi possível gravar o histórico em disco.':''} As mensagens excluídas não são restauradas.`,...safe});
    }finally{revoking.delete(id);}
  }

  return async function handle(i) {
    const button=i.isButton()&&i.customId.startsWith('remover:');
    const command=i.isChatInputCommand()&&['configurar','estatisticas','recuperarlogs'].includes(i.commandName);
    if(!button&&!command) return;
    if(!i.inGuild()||i.guildId!==getGuildId()){
      await i.reply({content:'Este recurso não está disponível neste servidor.',...hidden});return;
    }
    const required=button||i.commandName==='estatisticas'?mod:admin;
    if(!i.memberPermissions?.has(required)){
      await i.reply({content:'Você não tem permissão para utilizar este recurso.',...hidden});return;
    }
    try {
      await i.deferReply(hidden);
      if(button) await reverse(i);
      else if(i.commandName==='configurar') await configure(i);
      else if(i.commandName==='estatisticas') await statistics(i);
      else await recover(i);
    } catch(error) {
      console.warn('Operação administrativa:',error.message);
      const reply={content:`⚠️ ${String(error.message??'Não foi possível concluir a operação.').slice(0,1200)}`,...safe};
      try{if(i.deferred||i.replied) await i.editReply(reply);else await i.reply({...reply,...hidden});}catch{}
    }
  };
}
