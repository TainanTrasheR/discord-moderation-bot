import { mkdtemp, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Os relatórios são escritos em disco temporário, em partes de até 1 MiB.
// Isso evita acumular todo o conteúdo das mensagens na memória do bot.
export class DeletionReport {
  constructor(maxBytes = 1024 * 1024) {
    this.parts = [];
    this.count = 0;
    this.dir = null;
    this.maxBytes = maxBytes;
  }
  async append(records) {
    if (!records.length) return;
    this.dir ??= await mkdtemp(join(tmpdir(), 'discord-mod-log-'));
    for (const entry of records) {
      const data = Buffer.from(entry + '\n\n', 'utf8');
      let part = this.parts.at(-1);
      if (!part || (part.bytes + data.length > this.maxBytes && part.bytes > 0)) {
        part = { path: join(this.dir, `parte-${this.parts.length + 1}.txt`), bytes: 0 };
        this.parts.push(part);
      }
      await appendFile(part.path, data, { mode: 0o600 });
      part.bytes += data.length;
      this.count++;
    }
  }
  async clean() {
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
}

export function snapshotDeletion(channel, message) {
  const when = new Date(message.createdTimestamp).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const text = typeof message.content === 'string' && message.content.length
    ? message.content.split(/\r?\n/).map(line => '  ' + line).join('\n')
    : '  [Sem texto disponível]';
  const attachments = [...(message.attachments?.values() ?? [])].map(a => a.name ?? '(arquivo sem nome)');
  const stickers = [...(message.stickers?.values() ?? [])].map(s => s.name ?? '(figurinha)');
  return [
    '========================================',
    `Canal: #${channel.name ?? channel.id} (ID: ${channel.id})`,
    `Autor: ${message.author?.tag ?? message.author?.username ?? 'desconhecido'} (ID: ${message.author?.id ?? 'desconhecido'})`,
    `Mensagem ID: ${message.id}`,
    `Enviada em: ${when} (horário de Brasília)`,
    'Conteúdo:',
    text,
    ...(attachments.length ? ['Anexos (nomes): ' + attachments.map(a => JSON.stringify(a)).join(', ')] : []),
    ...(stickers.length ? ['Figurinhas: ' + stickers.map(a => JSON.stringify(a)).join(', ')] : []),
    ...(message.embeds?.length ? ['Embeds presentes: ' + message.embeds.length] : []),
  ].join('\n');
}

// O erro de gravação não pode provocar uma segunda tentativa de excluir a
// mensagem que já foi apagada, nem impedir a aplicação do castigo.
export async function recordConfirmed(stats, records) {
  if (!stats.report || !records.length) return;
  try {
    await stats.report.append(records);
  } catch (error) {
    const note = `Falha ao registrar mensagens excluídas: ${error.message}`;
    stats.errors.push(note);
    console.warn(note);
  }
}
