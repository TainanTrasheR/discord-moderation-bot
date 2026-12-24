# Bot de moderação automática para Discord

Bot desenvolvido em JavaScript (Node.js e Discord.js v14), com configuração de moderação por canal, pesquisa paginada de mensagens e gerenciamento de ocorrências.

## Recursos
- Detecção em um canal configurável, com modo de simulação.
- Busca de mensagens de um usuário em um intervalo configurável, exclusão e timeout.
- Comandos administrativos, estatísticas, logs com identificação de casos e recuperação de relatórios pendentes.
- Arquivamento opcional de imagens, com limites por arquivo e por ocorrência.
- Retentativas em falhas temporárias, prevenção de duplicidade e botão de reversão de timeout.
- Testes automatizados com o test runner do Node.js.

## Tecnologias
JavaScript (ES Modules), Node.js 22.12+, Discord.js v14, armazenamento local em JSON.

## Instalação
1. Tenha uma aplicação de bot no [Discord Developer Portal](https://discord.com/developers/applications). Habilite **Message Content Intent** e instale o bot em um servidor de teste.
2. Conceda somente as permissões necessárias: ver canais, ler histórico, gerenciar mensagens, castigar membros e, para logs, enviar mensagens, inserir links e anexar arquivos. Para varrer tópicos privados, podem ser necessárias permissões adicionais.
3. Na raiz do projeto, copie os arquivos de exemplo para criar os arquivos privados.

PowerShell:
```powershell
Copy-Item .env.example .env
Copy-Item config.example.json config.json
npm install
```

Bash:
```bash
cp .env.example .env
cp config.example.json config.json
npm install
```

4. Preencha `DISCORD_TOKEN` no arquivo `.env`; informe o ID do canal de acionamento em `config.json`. Se utilizar logs, informe um canal privado diferente do acionador.
5. Execute:

```bash
npm test
npm start
```

O exemplo começa em modo de simulação, limitado ao canal de acionamento e sem arquivamento de imagens. Configure a abrangência, permissões e comportamento de acordo com as regras do servidor, e só habilite ações reais depois de testar em um servidor controlado.

## Comandos
| Comando | Função |
| --- | --- |
| `/configurar` | Consulta e altera parâmetros (administradores). |
| `/estatisticas` | Consulta indicadores de moderação. |
| `/recuperarlogs` | Reenvia relatórios pendentes (administradores). |

`ativado:false` pausa a detecção; `simulacao:true` permite testar a detecção sem excluir mensagens ou castigar membros. Há suporte a um único canal de acionamento. A reversão de castigo não restaura mensagens excluídas.

## Segurança e privacidade

Nunca publique o token, o arquivo `.env`, a configuração real do servidor ou a pasta `data/`. O bot pode registrar conteúdo de mensagens e imagens; permita acesso somente a moderadores autorizados, use políticas de retenção adequadas e mantenha o canal de logs privado. O exemplo e os testes não contêm registros reais de usuários.

O arquivo `.gitignore` exclui os dados e configurações reais; verifique o conteúdo antes de cada commit. Use o bot apenas em servidores nos quais possui autorização.

## Verificação
A versão de portfólio reúne os fontes da última atualização arquivada. Não inclui arquivos de hospedagem, credenciais, registros reais nem dependências instaladas. Os testes unitários são locais; o funcionamento em um servidor Discord real depende de credenciais, permissões e testes de integração.

Os arquivos são disponibilizados sem uma licença de código aberto definida; o titular deve escolher uma licença antes de conceder permissão de uso ou redistribuição.
