# Estado do projeto

Ponto de partida para quem abre uma conversa nova neste repositório. Leia isto, depois `CLAUDE.md`, depois a seção da spec do item que você for tocar.

Última atualização: PR 5 concluído.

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
| 7 | Portal, telas principais | não começou |
| 8 | Custos e export | não começou |
| 9 | Budget e alertas | não começou |
| 10 | Control plane, pausar e retomar | não começou |
| 11 | Console StartU | não começou |
| 12 | Catálogo declarativo de conectores | não começou |

555 testes. `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` e `pnpm build` verdes.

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

## Pendências técnicas conhecidas

- Os jobs de manutenção (`ensureTelemetryPartitions`, `monitorDefaultPartitions`, `purgeExpiredPayloads`) existem e têm teste, mas **não estão agendados** em `apps/worker/src/index.ts`. A folga de dois meses de partição segura isso por enquanto
- Payload em produção ainda vai para disco local. R2 entra trocando só a implementação da porta em `apps/worker/src/storage`
- Supabase Auth nunca foi exercitado contra instância real, só tipos e build
- `docker-compose.yml` não foi executado neste ambiente por bloqueio de rede; a validação foi contra Postgres e Redis locais
- Sem Playwright ainda, porque não existe tela. Passa a fazer sentido no PR 7

## Trabalhando em paralelo

Os PRs 6, 7 e 9 tocam áreas quase disjuntas e podem correr em conversas separadas:

- **PR 6** vive em `packages/connectors` e `apps/worker`
- **PR 7** vive em `apps/web`
- **PR 9** precisa de Redis e toca `apps/worker` mais migrations novas

PR 7 é o que mais destrava conversa paralela, porque nenhum outro item mexe em `apps/web`. Já os PRs 8, 9 e 10 dependem de decisões de schema que colidem entre si, então convém não rodar juntos.

Antes de abrir uma conversa nova, garanta que ela parte do commit mais recente da branch: as migrations são sequenciais e duas conversas gerando migration ao mesmo tempo colidem no número.
