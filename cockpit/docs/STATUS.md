# Estado do projeto

Ponto de partida para quem abre uma conversa nova neste repositório. Leia isto, depois `CLAUDE.md`, depois a seção da spec do item que você for tocar.

Última atualização: PR 7 concluído.

---

## Onde estamos

| PR | O que é | Estado |
| --- | --- | --- |
| 1 | Scaffold do monorepo | pronto |
| 2 | Evento canônico, normalizer e motor de preços | pronto |
| 3 | Tenancy, auth, RBAC e RLS | pronto |
| 4 | Ingest service assinado | pronto |
| 5 | Worker, particionamento, mascaramento | pronto |
| 6 | Connector n8n pull | não começou |
| 7 | Portal, telas principais | pronto |
| 8 | Custos e export | não começou |
| 9 | Budget e alertas | não começou |
| 10 | Control plane, pausar e retomar | não começou |
| 11 | Console StartU | não começou |
| 12 | Catálogo declarativo de conectores | não começou |

603 testes. `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` e `pnpm build` verdes, com Postgres e Redis de pé (nenhuma suíte pulada).

## O que o PR 7 entregou

Quatro telas em `apps/web`, todas Server Components, todas lendo por `packages/db`:

- **Visão geral** (`/`): as cinco métricas da spec, sem a grade de cartões iguais que o piso de qualidade recusa. A hierarquia é frase de abertura, depois o que pede ação hoje (agente parado, agente sem nome), depois o gráfico de volume e custo sobrepostos, e só então as métricas subordinadas
- **Agentes** (`/agentes`): lista filtrada por permissão, com `discovered` no topo, faixa de atividade que mostra o buraco e não a curva, e destaque para silêncio acima de 48 h
- **Detalhe do agente** (`/agentes/[agentId]`): distribuição de latência em degraus, consumo por modelo e erros agrupados por assinatura, com identificadores normalizados para 400 falhas iguais virarem uma linha
- **Detalhe da execução** (`/execucoes/[runId]`): cascata de spans em escala linear, com largura mínima para o passo de 12 ms não sumir, recuo para aninhamento e os três casos de payload (não guardado, expirado, guardado) tratados como situações distintas

O que sustenta a honestidade dos números está em `CostValue` e em `CostAggregate`: custo nulo, custo parcial e custo zero são três estados diferentes na tela, e o total parcial vem marcado com quantas execuções ficaram de fora dele.

## O que já funciona de ponta a ponta

POST assinado no ingest, evento normalizado e mascarado, job na fila, worker precifica e persiste `runs` e `spans`, payload vai para object storage, `agent_metrics_daily` recalculado. Reprocessar o mesmo evento não duplica nem altera métrica, e há teste provando isso com Postgres e Redis reais.

## Como subir

```bash
pnpm install
cp .env.example .env
pnpm infra:up      # Postgres e Redis
pnpm db:reset      # migrations e seed
pnpm dev           # web:3000, ingest:3001, worker
```

Contas do seed: `admin@acme.test` (vê dois agentes), `member@acme.test` (vê um) e `staff@startu.test` (cross-tenant).

## Decisões em aberto que bloqueiam trabalho

Duas precisam de decisão de produto antes de virarem código. Estão descritas em detalhe no commit do PR 5.

**1. Identidade de span.** `replaceSpans` tem semântica de snapshot: um `step.completed` atrasado apaga a waterfall inteira do run. As duas saídas óbvias estão erradas enquanto span não tiver identidade estável, porque `seq` é opcional. O caminho é uma migration com `source_event_id` ou `seq` obrigatório, mais `upsertSpans` no lugar de `replaceSpans`.

**2. Escopo do mascaramento.** Hoje cobre só o bloco `payload`. `error.message`, `metadata`, `business` e `steps[].name` vão crus para coluna do Postgres, inclusive para tenant em `payload_mode: none`. Ampliar muda o que o run detail mostra e o que o suporte consegue investigar.

Outras decisões abertas, da seção 11 da spec: nome comercial, se o produto é cobrado à parte, se haverá markup sobre tokens, e qual cliente piloto.

## O que não está no escopo dos 12 PRs

Pagamento, cobrança e faturamento **não aparecem em nenhum dos 12 PRs**. A spec põe "faturamento de consumo" na Fase 3, junto de gateway de LLM, OTLP, SDKs, white label e SSO. Para operar com clientes próprios dentro do contrato de consultoria, nada disso é necessário.

## Publicação

O projeto Supabase `cockpit` (região São Paulo, ref `qwkdccpgxwcnkktxxwsn`) está criado e com **as onze migrations aplicadas**: 24 tabelas, 8 partições, 33 policies. Falta apenas o seed, que depende de existir uma conta em `auth.users` para se apoiar.

O linter de segurança do Supabase acusou quatro avisos. Três foram corrigidos na migration 0011 e o quarto é divergência consciente:

- `app.current_user_id`, `app.reject_audit_mutation` e `app.ensure_telemetry_partitions` tinham `search_path` mutável. A primeira é a mais séria: ela é a função que a RLS usa para saber quem é o ator, e aparece direto no `USING` de várias policies, onde quem manda no `search_path` é a sessão que consulta. Hoje o papel `authenticated` do Supabase não consegue criar schema, então o ataque não está disponível, mas o isolamento entre tenants inteiro não deveria depender de um privilégio que alguém pode afrouxar num painel
- `citext` instalada no schema `public` fica como está. Mover a extensão exigiria derrubar e recriar `tenants.slug`, `users.email` e `agents.key`, com os índices únicos e as chaves estrangeiras que dependem delas. O ganho é organizacional e o risco é de perda de dado

Dois ajustes que só apareceram contra uma instância real, ambos já no código:

- **Migration 0010** espelha `auth.users` em `users`. Sem ela, o login por magic link funcionava e o portal respondia que a conta não tinha vínculo com empresa nenhuma, porque a RLS compara o `sub` do JWT com `users.id` e o seed gerava `users.id` com `randomUUID()`. Os dois nunca coincidiam. O espelho não concede acesso: quem concede continua sendo `memberships`, por convite
- **`createConnection` desliga statement preparado atrás de pooler em modo transação** (porta 6543 ou `pgbouncer=true`), que é a conexão recomendada para serverless. Sem isso o app quebraria em produção com `prepared statement does not exist`, de forma intermitente e dependente de carga

## Pendências técnicas conhecidas

- Os jobs de manutenção (`ensureTelemetryPartitions`, `monitorDefaultPartitions`, `purgeExpiredPayloads`) existem e têm teste, mas **não estão agendados** em `apps/worker/src/index.ts`. A folga de dois meses de partição segura isso por enquanto
- Payload em produção ainda vai para disco local. R2 entra trocando só a implementação da porta em `apps/worker/src/storage`
- Supabase Auth nunca foi exercitado contra instância real, só tipos e build
- `docker-compose.yml` não foi executado neste ambiente por bloqueio de rede; a validação foi contra Postgres e Redis locais
- **Sem Playwright.** O critério de aceite do PR 7 pedia um teste Playwright de permissão. Ele não foi escrito, e o motivo é que o fluxo de login por magic link exige uma instância real do Supabase para emitir o cookie assinado: sem ela, o teste só poderia rodar com um desvio de autenticação, que é um buraco de segurança pior que a ausência do teste. O critério em si está coberto por um caminho mais forte, em `apps/web/src/components/portal/agents-list.integration.test.tsx`: dois atores reais, RLS ligada, chamada ao mesmo router da tela, e a asserção é sobre o **HTML entregue**, provando que a chave do agente restrito não aparece na marcação do member. Playwright entra quando houver um Supabase de teste
- **Flaky do job de partição: diagnosticado e corrigido.** `maintenance.integration.test.ts > rodar duas vezes cria a particao que falta` falhava de forma intermitente. A causa não era o job: o teste comparava a **lista global de partições** do banco, e partição não pertence a tenant nenhum, pertence ao banco inteiro. As suítes de integração dos vários pacotes rodam em paralelo contra o mesmo Postgres, e a de `packages/db` cria `runs_2031_01` para provar a faixa e depois a remove. Nascendo ou morrendo entre duas leituras, ela quebrava a comparação. A asserção passou a ser sobre as partições que o próprio teste espera. Dez execuções completas seguidas depois disso, todas verdes

## Trabalhando em paralelo

Com o PR 7 fechado, os que podem correr em paralelo são o 6 e o 9:

- **PR 6** vive em `packages/connectors` e `apps/worker`
- **PR 9** precisa de Redis e toca `apps/worker` mais migrations novas

O PR 8 (custos e export) agora tem onde se apoiar: ele reaproveita `getOverview` e o padrão de custo incompleto de `packages/db/src/repositories/portal.ts`, e não deveria criar leitura nova do zero. Já os PRs 8, 9 e 10 dependem de decisões de schema que colidem entre si, então convém não rodar juntos.

Antes de abrir uma conversa nova, garanta que ela parte do commit mais recente da branch: as migrations são sequenciais e duas conversas gerando migration ao mesmo tempo colidem no número.
