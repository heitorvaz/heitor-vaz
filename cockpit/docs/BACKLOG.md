# BACKLOG

Doze PRs, em ordem. Cada bloco é um prompt que pode ser colado direto no Claude Code.
Regra: um PR por vez, `pnpm typecheck && pnpm test` verde antes de abrir o próximo.

Referências fixas em todo prompt: `CLAUDE.md` e `docs/ARCHITECTURE.md`.

---

## PR 1: Scaffold do monorepo

**Prompt**
> Leia CLAUDE.md e docs/ARCHITECTURE.md seções 5 e 9. Crie o scaffold do monorepo pnpm + Turborepo com os pacotes descritos em CLAUDE.md seção 5. Configure TypeScript estrito compartilhado, ESLint, Prettier, Vitest e um docker-compose local com Postgres e Redis. Configure Drizzle em packages/db apontando para o Postgres local. Crie um script `pnpm db:reset` que derruba, migra e roda o seed. Não crie nenhuma tabela de domínio ainda, apenas a infraestrutura.

**Aceite**
- `pnpm install && pnpm dev` sobe web e ingest sem erro
- `pnpm typecheck` e `pnpm test` passam com pelo menos um teste trivial
- README com passo a passo de setup local em português

**Fora do escopo**: qualquer tabela de domínio, qualquer tela.

---

## PR 2: Evento canônico em packages/core

**Prompt**
> Leia docs/ARCHITECTURE.md seção 3.1. Implemente em packages/core os tipos e schemas Zod do evento canônico, com os tipos run.started, run.finished, run.failed, step.completed, metric.custom e agent.heartbeat. Implemente a função `normalize(rawEvent, connectorType): CanonicalEvent[]` com o normalizer genérico HTTP. Implemente o motor de preços: `priceUsage(usage, at): { costUsd, costBrl, fxRate, pricingSource }`, resolvendo model_pricing por provider, model e data, com fallback explícito `unpriced` quando o modelo é desconhecido. Nunca retorne custo zero silenciosamente para modelo desconhecido. Este pacote não pode importar Next nem Hono.

**Aceite**
- Testes de tabela cobrindo: evento válido, evento com campo faltando, modelo desconhecido, usage com cache tokens, câmbio congelado no resultado
- Cobertura do pacote acima de 85%

---

## PR 3: Tenancy, auth e RBAC

**Prompt**
> Leia docs/ARCHITECTURE.md seções 2.1, 2.2 e 2.3. Crie as migrations de tenants, users, memberships, teams, team_members, agent_access e audit_log. Ative RLS em todas elas. Integre Supabase Auth no apps/web com login por magic link e fluxo de convite. Implemente o TenantContext e o resolvedor de permissão, incluindo a regra de visibilidade de agente por união (acesso direto, por time, por ownership) e a constraint configurável max_admins com default 1. Implemente `startu_staff` como terceiro nível, com impersonation que grava audit_log e mostra banner permanente na UI.

**Aceite**
- Teste que cria dois tenants e prova que nenhum enxerga dado do outro, tanto pela aplicação quanto por query direta com o papel do usuário (RLS)
- Teste que prova que member não enxerga agente sem `agent_access`
- Teste que prova que impersonation gera registro em audit_log
- Tentativa de criar segundo admin em tenant com max_admins = 1 falha com erro claro

---

## PR 4: Ingest service

**Prompt**
> Leia docs/ARCHITECTURE.md seções 3 e 3.1. Implemente apps/ingest em Hono com POST /v1/ingest/events aceitando evento único ou array de até 500. Autenticação por chave Bearer com hash Argon2 e verificação HMAC SHA-256 do body com janela de replay de 5 minutos. Idempotência por unique(connection_id, external_event_id). Rate limit por chave. Resposta 202 em menos de 100ms, com enfileiramento em BullMQ. Implemente auto-provisionamento: evento de agent.key desconhecido cria o agente em status `discovered`. Gere OpenAPI a partir dos schemas Zod.

**Aceite**
- Teste de contrato: assinatura inválida retorna 401, evento duplicado retorna 202 sem duplicar, batch parcialmente inválido retorna 207 com detalhe por item
- Teste de performance simples provando p95 abaixo de 100ms sem o worker rodando
- Nenhum payload bruto persistido em Postgres, apenas referência

---

## PR 5: Worker, persistência e rollup

**Prompt**
> Leia docs/ARCHITECTURE.md seções 2.3 e 3.2. Implemente apps/worker consumindo a fila: normalize, price, persist em runs e spans, upload de payload para object storage com TTL por tenant, e atualização de agent_metrics_daily. Implemente as partições mensais de runs e spans e o job que cria a partição do mês seguinte. Implemente mascaramento no ingest antes da persistência (CPF, CNPJ, telefone, e-mail, cartão) com modo por tenant: none, masked ou full.

**Aceite**
- Teste ponta a ponta: POST no ingest, worker processa, run persistido com custo correto em USD e BRL, agent_metrics_daily atualizado
- Teste de mascaramento nos três modos
- Reprocessar o mesmo evento não duplica nem altera métrica

---

## PR 6: Connector n8n (pull)

**Prompt**
> Leia docs/ARCHITECTURE.md seções 3 porta 2 e 4. Implemente em packages/connectors o connector n8n-pull: worker agendado que consome GET /api/v1/executions da instância do cliente com cursor por startedAt, normaliza para o evento canônico e injeta na mesma fila do ingest. Credencial guardada no cofre, nunca no banco de aplicação. Trate o caso de o n8n não expor custo de token: marque o run como `cost_estimated` e não invente número.

**Aceite**
- Fixtures de execução real do n8n em packages/connectors/n8n/fixtures/
- Teste de retomada por cursor após falha, sem perder nem duplicar execução
- Instância inacessível marca a connection como `error` com mensagem útil, sem derrubar o worker

---

## PR 7: Portal, telas principais

**Prompt**
> Leia docs/ARCHITECTURE.md seção 6. Implemente no apps/web as telas Overview, lista de Agentes, detalhe do Agente e Run detail, com tRPC e os componentes shadcn. Run detail mostra os spans em waterfall com tokens e custo por passo. Toda lista respeita a permissão do usuário. Estado vazio explícito em todas as telas, sem dado mock. Textos de UI em português do Brasil, sem travessões e sem emoji.

**Aceite**
- Teste Playwright: member logado vê apenas os agentes liberados, admin vê todos
- Nenhuma chamada de dado fora do repositório de packages/db
- Telas funcionam com zero dados sem quebrar

---

## PR 8: Módulo de custos e export

**Prompt**
> Leia docs/ARCHITECTURE.md seções 3.2 e 6. Implemente a tela de Custos com breakdown por agente, modelo, provider e período, comparativo mês a mês, e export em CSV e PDF. Implemente o job diário que sincroniza o catálogo de preços a partir da fonte externa configurada e registra mudanças de preço com data de vigência, sem alterar custo já calculado.

**Aceite**
- Teste que prova que mudança de preço hoje não altera custo de run de ontem
- Export bate com o que está na tela, com o mesmo filtro aplicado
- Modelo sem preço aparece em uma fila visível no console StartU, não some

---

## PR 9: Budget em tempo quase real e alertas

**Prompt**
> Leia docs/ARCHITECTURE.md seções 7.3 e 7.5. Implemente budget_counters em Redis atualizado a cada evento processado, com espelho persistente e reconciliação noturna contra o Postgres. Implemente budgets por escopo (tenant, agent, connection) e período, com warn_pct e ação on_exceed. Implemente alert_rules com os tipos error_rate, cost, latency, silence e budget, e os canais e-mail e webhook. Divergência acima de 2% na reconciliação gera tarefa no console StartU.

**Aceite**
- Teste que simula cruzar 80% e 100% do budget e prova que o alerta dispara uma única vez por período
- Teste da regra de silêncio: agente sem executar há N horas dispara alerta
- Reconciliação corrige contador divergente e registra o ajuste

**Fora do escopo**: a ação de pausar, que é o PR 10.

---

## PR 10: Control plane

**Prompt**
> Leia docs/ARCHITECTURE.md seção 7 inteira. Implemente agent_control_state e control_actions. Implemente o ControlAdapter como interface, com duas implementações: n8n (POST /api/v1/workflows/{id}/deactivate e /activate) e cooperativo (GET /v1/control/state consultado pelo próprio agente). Implemente o cofre de credenciais do cliente com criptografia envelope e chave por tenant. Implemente a matriz de capacidades: a UI só mostra o botão de pausar onde o connector declara a capability. Toda ação é idempotente, tem retry com backoff e grava audit_log. Pausa automática por budget só ocorre se o tenant_admin tiver ativado a política, e sempre notifica o admin.

**Aceite**
- Teste que prova que pausar duas vezes não gera dois deactivate
- Teste que prova que connector sem capability `pause` não expõe a ação nem pela API
- Teste que prova que a credencial do cliente nunca aparece em log, em resposta de API ou em erro
- Kill switch global desliga enforcement automático em todos os tenants

---

## PR 11: Console StartU

**Prompt**
> Leia docs/ARCHITECTURE.md seção 6, bloco Console StartU. Implemente a área cross-tenant em admin: lista de tenants com saúde, volume e custo, provisionamento de tenant e do primeiro admin, catálogo de preços de modelos, fila de modelos sem preço e de eventos com erro de parsing, e impersonation com banner e auditoria.

**Aceite**
- Usuário sem `is_startu_staff` recebe 404 em toda rota do console, não 403
- Toda ação do console grava audit_log com o tenant alvo

---

## PR 12: Catálogo declarativo de conectores

**Prompt**
> Leia docs/ARCHITECTURE.md seção 4. Implemente o catálogo declarativo: manifesto YAML por conector com auth, steps em markdown, downloads e actions (generate_key, await_first_event). A UI renderiza o wizard a partir do manifesto, sem código específico por plataforma. O passo await_first_event usa SSE e fica verde sozinho ao receber o primeiro evento, mostrando preview do payload. Entregue os manifestos de n8n webhook, n8n API pull, HTTP genérico e Leavo.ai, mais o sub-workflow n8n de telemetria em JSON pronto para importar.

**Aceite**
- Adicionar um conector novo não exige tocar em nenhum componente React
- Wizard completo do n8n webhook funciona de ponta a ponta em ambiente local
- Sub-workflow n8n importa e envia evento válido sem edição manual além da chave
