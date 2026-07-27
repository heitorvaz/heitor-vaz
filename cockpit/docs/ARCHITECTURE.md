# Control Plane de Agentes (codinome: Cockpit)
### Documento de arquitetura para kickoff no Claude Code
StartU Marketing e Tecnologia | v0.1 | Julho 2026

---

## 1. Problema e posicionamento

Hoje a StartU entrega agentes espalhados em vários runtimes (n8n, Leavo.ai, código nativo, plataformas de terceiros). O cliente não tem visibilidade unificada de:

1. Quais agentes existem e o que cada um faz
2. Quanto cada agente está rodando (volume, sucesso, latência)
3. Quanto cada agente está custando (tokens, modelo, provedor, custo em BRL)
4. O que aconteceu dentro de uma execução específica quando algo deu errado

O Cockpit é o **plano de controle de observabilidade e FinOps de agentes**, multi-tenant, entregue como parte do pacote de Consulting da StartU. Ele não executa agentes: ele os observa, precifica, audita e governa.

### Diferença crítica em relação ao Paperclip

O Paperclip é um **orquestrador** (ele dispara os agentes via heartbeat, gerencia org chart, tickets, workspaces, aprovações). O que queremos é o **plano de observabilidade** que no Paperclip é apenas um dos doze subsistemas (Budget & Cost Control + Activity & Events).

Consequência prática: **não forkar o Paperclip**. Motivos:

| Critério | Fork do Paperclip | Build próprio (recomendado) |
|---|---|---|
| Aproveitamento real do código | ~15 a 20% (cost events, multi-company, RBAC) | 100% do que for escrito |
| Peso carregado | 3.200 commits, monorepo com CLI, adapters, workspaces git, plugins, heartbeat engine | Só o necessário |
| Merge com upstream | Doloroso, o projeto muda rápido | Não se aplica |
| Modelo mental | Agente é funcionário que a plataforma executa | Agente é entidade externa que reporta telemetria |
| Time to market | Alto (entender base alheia) | Menor com Claude Code partindo de spec limpa |

O que **copiamos** do Paperclip como decisão de design comprovada:
- Tudo é `company_scoped` (isolamento total por tenant em cada entidade)
- Eventos de custo granulares por company, agente, projeto, provider e modelo
- Políticas de budget com threshold de aviso e hard stop
- Activity log imutável com atribuição de ator em toda ação mutante
- Sistema de adapters/plugins para não precisar forkar a cada nova integração

Deixamos a porta aberta: no futuro o próprio Paperclip pode virar **mais um connector** que reporta para o Cockpit.

### Comparação das três bases possíveis

**Opção A: build próprio**
Ganha: modelo de dados exatamente no formato do problema (agente como entidade de primeira classe, métricas de negócio junto do custo), white label total, controle de roadmap, zero risco de licença.
Perde: escreve tracing, catálogo de preços, viewer de execução e agregações do zero.

**Opção B: fork do Paperclip**
Ganha: multi-company com isolamento, RBAC, budget com hard stop, activity log, sistema de plugins e uma UI React já pronta.
Perde: o modelo mental é invertido. No Paperclip a plataforma **executa** o agente via heartbeat, resolve workspace, injeta secret e cobra o run que ela mesma disparou. No nosso caso o agente roda na casa do cliente e apenas **reporta**. Não existe camada de ingestão externa para forkar, ela teria que ser escrita de qualquer jeito, e metade da UI (tickets, org chart, workspaces git, aprovações de plano) seria desligada. Somado a isso, o repo lança release quase toda semana (v2026.722.0 em 22 de julho de 2026), então o fork diverge do upstream em poucas semanas e o benefício de "receber melhorias de graça" evapora.

**Opção C: Langfuse self-hosted como engine, portal próprio por cima**
Ganha: tracing, catálogo de preços de modelos, viewer de trace, dashboards, ingestão OTLP e SDKs prontos. <cite index="7-1">Todas as capacidades de produto (tracing, evals, prompt management, playground) são MIT sem limite de uso</cite>.
Perde, e este é o ponto que decide: <cite index="5-1">RBAC em nível de projeto, políticas de retenção de dados, audit log, mascaramento de dados no servidor e customização de UI exigem chave de licença Enterprise</cite>. <cite index="6-1">O RBAC do open source é apenas em nível de organização, com papéis OWNER, ADMIN, MEMBER, VIEWER e NONE</cite>. Ou seja, exatamente os cinco itens que o nosso requisito exige (membro vê só alguns agentes, audit log, retenção por LGPD, mascaramento de PII e white label) estão do lado pago. Some a isso a operação: Postgres mais ClickHouse mais Redis mais S3 para rodar, e nenhum conceito nativo de "agente" no nosso sentido, nem de custo por resultado de negócio, nem de pausar o agente.

| Critério | A: próprio | B: fork Paperclip | C: Langfuse |
|---|---|---|---|
| Encaixe no modelo de domínio | Alto | Baixo (orquestrador, não observador) | Médio (trace/session, não agente) |
| RBAC "membro vê só seus agentes" | Nativo | Adaptável | Enterprise pago |
| Audit log, retenção, mascaramento LGPD | Nativo | Nativo | Enterprise pago |
| Parar agente e hard stop de budget | A construir | Existe, mas para agentes que ele executa | Não existe |
| Métricas de negócio junto do custo | Nativo | A construir | A construir |
| White label por cliente | Total | Alto esforço | Enterprise pago |
| Complexidade operacional | Baixa | Média | Alta (ClickHouse) |
| Risco de divergir do upstream | Nulo | Alto | Médio |
| Esforço para o primeiro cliente em produção | Médio | Médio a alto | Médio |

**Recomendação: opção A, com dois reaproveitamentos pontuais em vez de fork.**
1. Catálogo de preços de modelos: consumir o `model_prices_and_context_window.json` do LiteLLM (licença permissiva, conferir antes de embarcar) como fonte diária do `model_pricing`, em vez de manter preço de provedor na mão. É a única parte do escopo que envelhece sozinha toda semana.
2. Schema de evento alinhado às semantic conventions `gen_ai.*` do OpenTelemetry, para aceitar quem já emite OTLP sem tradutor próprio.

E uma terceira decisão que economiza discussão futura: Langfuse e Paperclip não são concorrentes do Cockpit, são **fontes**. Cliente que já usa Langfuse vira um connector de pull. Cliente que rodar Paperclip vira outro. O Cockpit é a camada de consolidação e de relação com o cliente, que é onde está o valor da consultoria.

---

## 2. Modelo de domínio

### 2.1 Hierarquia

```
StartU (super admin, cross-tenant)
  └── Tenant / Conta do cliente (1 por empresa cliente)
        ├── Members (users com role)
        ├── Teams (opcional, agrupa members)
        ├── Connections (uma instância n8n, uma conta Leavo, um endpoint custom)
        │     └── Agents (entidade lógica observada)
        │           └── Runs (execuções)
        │                 └── Spans / Steps (llm call, tool call, http, decisão)
        └── Policies (budgets, alertas, retenção)
```

### 2.2 Papéis e visibilidade (RBAC)

Três níveis de identidade, não dois:

| Papel | Escopo | Permissões |
|---|---|---|
| `startu_staff` | Cross-tenant | Vê e configura tudo, impersona tenant com log de auditoria, gerencia catálogo de conectores e preços |
| `tenant_admin` | 1 por tenant (regra do cliente) | Vê todos os agentes do tenant, convida membros, cria conexões, define budgets, vê custos consolidados |
| `tenant_member` | Tenant | Vê **apenas** os agentes aos quais tem acesso explícito (via `agent_access` direto ou via `team`) |
| `tenant_viewer` (opcional) | Tenant | Igual member, mas somente leitura, sem ver custo se `hide_costs = true` |

Regra do "apenas 1 admin" é de negócio, não estrutural. Implementar como constraint configurável (`max_admins` no tenant, default 1) para não travar o dia em que um cliente pedir dois. Transferência de admin é uma ação auditada.

Visibilidade de agente para member resolve por união:
```
agentes_visiveis(user) =
    agent_access WHERE user_id = user
  ∪ agent_access WHERE team_id IN (times do user)
  ∪ agents WHERE owner_user_id = user
```

### 2.3 Entidades principais (esboço de DDL, Postgres)

```sql
-- Identidade e tenancy
tenants(id, slug, name, cnpj, plan, max_admins default 1, status,
        settings jsonb, retention_days, created_at)

users(id, email, name, avatar_url, is_startu_staff bool, created_at)

memberships(id, tenant_id, user_id, role enum(admin,member,viewer),
            status, invited_by, invited_at, accepted_at,
            unique(tenant_id, user_id))

teams(id, tenant_id, name)
team_members(team_id, user_id)

-- Conexões e agentes
connections(id, tenant_id, connector_type, name, status enum(pending,verifying,active,error,paused),
            config jsonb,              -- base_url da instância n8n, workspace id, etc
            credentials_ref text,      -- ponteiro para o secret store, nunca o segredo em si
            last_event_at, created_by, created_at)

ingest_keys(id, tenant_id, connection_id, key_prefix, key_hash, hmac_secret_ref,
            scopes text[], last_used_at, revoked_at)

agents(id, tenant_id, connection_id, external_id, key slug,   -- unique(tenant_id, key)
       name, description, category, owner_user_id,
       status enum(active,paused,archived),
       platform enum(n8n,leavo,http,openai_assistant,langchain,crewai,custom,paperclip),
       metadata jsonb, first_seen_at, last_seen_at)

agent_access(agent_id, user_id nullable, team_id nullable, level enum(view,operate))

-- Telemetria
runs(id, tenant_id, agent_id, external_run_id, parent_run_id,
     status enum(running,success,error,timeout,cancelled),
     started_at, ended_at, duration_ms,
     end_user_ref text,        -- id do usuário final do cliente, pseudonimizado
     channel text,             -- whatsapp, teams, api, cron
     input_ref, output_ref,    -- ponteiro para object storage, não o payload
     tokens_in, tokens_out, tokens_cached, cost_usd numeric(14,6), cost_brl numeric(14,6),
     error_code, error_message, tags text[], metadata jsonb,
     unique(tenant_id, agent_id, external_run_id))

spans(id, run_id, tenant_id, parent_span_id, seq int,
      type enum(llm,tool,http,retrieval,agent,decision,human),
      name, started_at, duration_ms, status,
      provider, model, tokens_in, tokens_out, tokens_cached,
      cost_usd, payload_ref, metadata jsonb)

events_raw(id, tenant_id, connection_id, external_event_id, received_at,
           payload_ref, signature_ok bool, processed_at, error,
           unique(connection_id, external_event_id))   -- idempotência

-- Precificação e agregação
model_pricing(id, provider, model, effective_from date, effective_to date,
              input_per_1m numeric, output_per_1m numeric, cached_input_per_1m numeric,
              currency default 'USD')
fx_rates(date, base, quote, rate)

agent_metrics_daily(tenant_id, agent_id, day date,
                    runs, runs_success, runs_error, tokens_in, tokens_out,
                    cost_usd, cost_brl, p50_ms, p95_ms,
                    primary key(tenant_id, agent_id, day))

-- Governança
budgets(id, tenant_id, scope enum(tenant,agent,connection), scope_id,
        period enum(daily,monthly), limit_brl, warn_pct default 80,
        on_exceed enum(notify,pause_alert), active)
alert_rules(id, tenant_id, type enum(error_rate,cost,latency,silence,budget),
            scope, threshold jsonb, channels jsonb, active)
alert_events(id, tenant_id, rule_id, fired_at, resolved_at, payload jsonb)
audit_log(id, tenant_id, actor_type enum(user,startu,system,api_key), actor_id,
          action, target_type, target_id, before jsonb, after jsonb, ip, at)
```

Notas de implementação:
- `runs` e `spans` particionadas por mês (`PARTITION BY RANGE (started_at)`). Isso adia a necessidade de ClickHouse ou Timescale por bastante tempo.
- Payload bruto (input/output, prompts) **nunca** em coluna do Postgres. Vai para object storage (R2 ou S3) com TTL por tenant, referenciado por `*_ref`. Barato, deletável por LGPD, não incha o banco quente.
- Todo acesso passa por `tenant_id`. Ativar RLS no Supabase como defense in depth, mesmo com o filtro já no app.

---

## 3. Ingestão: as cinco portas de entrada

O ponto mais importante do projeto. A regra é: **qualquer coisa que consiga fazer um POST HTTP é um agente conectável**.

### Porta 1: Webhook genérico de eventos (push) - v1, prioridade máxima
`POST /v1/ingest/events` com `Authorization: Bearer sk_live_...` e header `X-Cockpit-Signature` (HMAC SHA-256 do body).

- Aceita evento único ou array (batch até 500)
- Responde 202 imediatamente, processa assíncrono via fila
- Idempotência por `event_id` do cliente
- Auto-provisionamento: se `agent.key` chega e o agente não existe, cria em status `discovered` para o admin nomear depois. Isso elimina cadastro prévio e é o que faz o onboarding parecer mágico.

É a porta natural do n8n: um nó HTTP Request no fim do fluxo, ou melhor, um sub-workflow "StartU Telemetry" que o cliente importa uma vez e chama de qualquer lugar.

### Porta 2: Pull connectors (polling) - v1 para n8n
Worker agendado que consome a API pública da plataforma e normaliza para o schema canônico.
- n8n: `GET /api/v1/executions?includeData=true` com API key, cursor por `startedAt`
- Leavo.ai: API interna própria
- Vantagem: **zero alteração nos fluxos do cliente**. É assim que a StartU pluga um cliente legado em 20 minutos sem tocar em nenhum workflow.
- Desvantagem: n8n não expõe custo de token nativamente, então custo vem por estimativa ou pela porta 3.

### Porta 3: LLM Gateway proxy (opcional, muito poderoso) - v2
O cliente troca a `base_url` do provedor para `https://gw.cockpit.startu.com.br/openai/v1` e o Cockpit vira proxy transparente.
- Captura tokens e custo reais, sem instrumentar nada
- Resolve o buraco de custo dos agentes n8n e dos agentes nativos
- Habilita rate limit e hard stop de budget de verdade (bloqueia a chamada)
- Custo: passa a ser caminho crítico. Precisa de alta disponibilidade e fail-open configurável.

### Porta 4: OTLP / OpenTelemetry GenAI - v2
`POST /v1/otel/v1/traces`, compatível com as semantic conventions `gen_ai.*`.
Quem usa LangChain, LlamaIndex, Vercel AI SDK ou OpenLLMetry pluga com uma variável de ambiente. Baixo esforço, alto alcance no mercado dev.

### Porta 5: SDKs - v2
`@startu/cockpit-sdk` (TS) e `cockpit-py`, com decorator/wrapper:
```ts
await cockpit.run({ agent: "sdr-inbound", endUser: leadId }, async (run) => {
  const res = await openai.chat.completions.create({...});
  run.llm(res);         // extrai modelo, tokens, custo
  return res;
});
```

### 3.1 Schema canônico de evento

Tudo, de qualquer porta, é normalizado para isto:

```json
{
  "event_id": "evt_9f2a...",
  "type": "run.finished",
  "ts": "2026-07-27T14:03:11.220Z",
  "agent": { "key": "sdr-inbound", "name": "SDR Inbound", "platform": "n8n" },
  "run": {
    "id": "exec_88213",
    "parent_id": null,
    "status": "success",
    "started_at": "2026-07-27T14:03:02.100Z",
    "duration_ms": 9120,
    "channel": "whatsapp",
    "end_user_ref": "hash_5f3c9a"
  },
  "usage": [
    { "provider": "openai", "model": "gpt-4.1-mini",
      "tokens_in": 2140, "tokens_out": 380, "tokens_cached": 1024 }
  ],
  "steps": [
    { "type": "tool", "name": "consulta_crm", "duration_ms": 410, "status": "ok" },
    { "type": "llm", "name": "qualificacao_bant", "model": "gpt-4.1-mini", "duration_ms": 2200 }
  ],
  "business": { "lead_qualificado": true, "score_bant": 78, "reuniao_agendada": false },
  "payload": { "input": "...", "output": "..." },
  "tags": ["producao", "campanha-julho"]
}
```

Tipos de evento: `run.started`, `run.finished`, `run.failed`, `step.completed`, `metric.custom`, `agent.heartbeat`.

O bloco `business` é o diferencial comercial: ele conecta custo a resultado. "Este agente custou R$ 412 no mês e gerou 88 leads qualificados, R$ 4,68 por lead" é a frase que renova contrato de consultoria. Nenhuma ferramenta genérica de observabilidade de LLM entrega isso, porque elas não sabem o que é um lead qualificado no negócio do cliente.

### 3.2 Motor de precificação
1. Se o evento traz `cost_usd` explícito, usa ele
2. Senão, resolve `model_pricing` por (provider, model, data do run) e calcula
3. Modelo desconhecido cai em `unpriced` e gera tarefa no admin da StartU (não silencia)
4. Converte para BRL pela `fx_rates` do dia (PTAX ou fonte escolhida), congelando a taxa no registro para o histórico não mudar retroativamente
5. Suporta markup por tenant (`cost_multiplier`), caso a StartU revenda o consumo

---

## 4. Onboarding self-serve de agentes

Requisito explícito: hoje a StartU configura, no futuro o cliente liga sozinho seguindo um passo a passo por plataforma.

Solução: **catálogo declarativo de conectores**. Cada conector é um manifesto versionado, não código hardcoded na UI.

```yaml
id: n8n-webhook
name: n8n (via webhook)
category: automacao
logo: /connectors/n8n.svg
difficulty: facil
estimated_minutes: 5
auth:
  - key: instance_url
    label: URL da sua instância n8n
    type: url
    required: true
steps:
  - title: Gere sua chave de ingestão
    body_md: |
      Clique em Gerar chave. Guarde o valor, ele aparece uma única vez.
    action: generate_key
  - title: Importe o workflow de telemetria
    body_md: |
      Baixe o arquivo abaixo e importe no seu n8n em Workflows > Import from File.
      Depois abra as credenciais e cole a chave gerada no passo anterior.
    download: /connectors/n8n/StartU_Telemetry.json
  - title: Chame o sub-workflow no fim de cada agente
    body_md: |
      Adicione um nó Execute Workflow apontando para StartU Telemetry
      no final do fluxo que você quer monitorar.
    snippet_json: "{{ n8n_node_snippet }}"
  - title: Verificação
    body_md: Rode o fluxo uma vez. Estamos aguardando o primeiro evento.
    action: await_first_event
    timeout_seconds: 600
```

A UI renderiza o wizard a partir do manifesto. O passo `await_first_event` faz polling ou SSE e vira verde sozinho quando o evento chega, com preview do payload recebido. Esse feedback ao vivo é o que faz o cliente não abrir chamado.

Conectores do catálogo inicial: n8n (webhook), n8n (API pull), Leavo.ai, HTTP genérico / cURL, Make, Dify, OpenAI Assistants, Código próprio (SDK), Paperclip.

---

## 5. Stack e topologia

Alinhado ao que a StartU já opera (Supabase, Node/TS, n8n) para não criar dívida de conhecimento.

```
                         ┌──────────────────────────┐
   n8n, Leavo, custom ───┤  Ingest Service (Hono)   │  edge, stateless
   OTLP, SDK, Gateway    │  auth + HMAC + rate limit│
                         └────────────┬─────────────┘
                                      │ enqueue
                              ┌───────▼────────┐
                              │  Queue (BullMQ │
                              │  ou CF Queues) │
                              └───────┬────────┘
                                      │
                    ┌─────────────────▼──────────────────┐
                    │  Workers                            │
                    │  normalize > price > persist >      │
                    │  rollup > alert                     │
                    └─────────────────┬───────────────────┘
                                      │
        ┌─────────────────────────────▼──────────────────────────┐
        │  Postgres (Supabase)          Object Storage (R2)      │
        │  runs, spans, metrics, RLS    payloads com TTL         │
        └─────────────────────────────┬──────────────────────────┘
                                      │
                        ┌─────────────▼──────────────┐
                        │  Portal (Next.js 15 + tRPC)│
                        │  cliente + admin StartU    │
                        └────────────────────────────┘
```

| Camada | Escolha | Justificativa |
|---|---|---|
| Monorepo | pnpm + Turborepo, TS end to end | Um tipo compartilhado entre ingest, worker e portal elimina classe inteira de bug |
| Portal | Next.js 15 App Router, shadcn/ui, Tailwind, Recharts | Velocidade de UI, o Claude Code é muito produtivo aqui |
| API interna | tRPC (portal) | Type safety fim a fim sem manter OpenAPI para consumo próprio |
| API pública | Hono + Zod + OpenAPI gerado | Contrato público estável para clientes e integrações |
| Ingest | Serviço separado do portal | Perfil de escala e disponibilidade diferentes. Ingest não pode cair porque o portal caiu |
| Banco | Postgres via Supabase, particionado | Já é a casa da StartU. RLS de graça. Analytics OK até dezenas de milhões de linhas |
| Fila | BullMQ + Redis (ou Cloudflare Queues) | Desacopla ingestão de processamento, dá retry e DLQ |
| Auth | Supabase Auth com magic link + convite por e-mail | Multi-tenant com RLS nativo. Migrar para WorkOS quando aparecer cliente exigindo SSO/SAML |
| Storage | Cloudflare R2 | Sem egress, TTL por bucket, atende retenção LGPD |
| Deploy | Portal na Vercel, ingest e workers em Fly.io ou Railway | Simples de operar para o tamanho do time |

Abstrair o acesso a `runs`/`spans` atrás de um repositório desde o dia um. É o que permite trocar Postgres por ClickHouse depois sem reescrever o produto.

### 5.1 Topologia de deploy e domínios

Um único deployment serve todos os clientes. Não sobe instância por cliente.

```
app.<marca>.com.br        portal do cliente (Vercel)
admin.<marca>.com.br      console StartU, cross-tenant (mesmo app, rota protegida)
ingest.<marca>.com.br     endpoint público de ingestão (Fly.io ou Railway)
gw.<marca>.com.br         gateway de LLM, fase 2
```

O tenant é resolvido no login pela `membership` do usuário, não por subdomínio. Custom domain por cliente (`painel.cliente.com.br` apontando para o app) é feature de fase 3 e não altera a arquitetura.

A marca ainda não está definida. Todo nome visível vem de `packages/core/src/brand.ts` mais variáveis de ambiente (`NEXT_PUBLIC_APP_NAME`, `APP_DOMAIN`). Nenhuma string de marca hardcoded em componente, nome de tabela, prefixo de chave de API ou header HTTP. Usar `cockpit` como identificador técnico interno, que permanece mesmo depois da marca definida.

Custo de infraestrutura estimado na fase inicial: US$ 80 a 150 por mês (Supabase Pro, Vercel, Fly.io, Redis gerenciado, R2). Cresce com volume de eventos, não com número de clientes.

---

## 6. Superfície do produto

### Portal do cliente
- **Overview**: cards de runs, taxa de sucesso, custo do mês contra budget, custo por run, agentes ativos. Série temporal de execuções e custo. Top 5 agentes por custo e por erro
- **Agentes**: lista filtrada por permissão, status, plataforma, dono, última execução, custo 30d, sparkline
- **Detalhe do agente**: métricas, distribuição de latência, breakdown por modelo, erros recorrentes agrupados por assinatura, timeline de runs
- **Run detail**: timeline de spans em waterfall, input e output (respeitando mascaramento), tokens e custo por step, erro com stack
- **Custos**: breakdown por agente, modelo, provider, período. Export CSV e PDF. Comparativo mês a mês
- **Alertas**: regras e histórico
- **Time**: membros, convites, papéis, acessos por agente (só admin)
- **Conexões**: wizard do catálogo, status, chaves, log de últimos eventos recebidos

### Console StartU (cross-tenant)
- Lista de tenants com saúde, volume, custo e MRR de consumo
- Impersonation com banner permanente e registro em `audit_log`
- Catálogo de conectores e de preços de modelos
- Fila de `unpriced models` e de eventos com erro de parsing
- Provisionamento de tenant e do primeiro admin

---

## 7. Controle, enforcement de budget e alertas

Decisão tomada: a v1 não é somente leitura. Ela precisa **parar o agente**, aplicar **hard stop de budget** e disparar **alertas**. Isso deixa de ser um painel e vira plano de controle bidirecional, o que muda três coisas na arquitetura.

### 7.1 Os três pontos de enforcement

| Ponto | Como funciona | Latência | Mata execução em curso | Custo de implementação |
|---|---|---|---|---|
| **Cooperativo** (recomendado para v1) | O agente consulta `GET /v1/control/state?agent=...` no início do fluxo e aborta se `paused`. No n8n é um nó IF no começo, já embutido no sub-workflow de telemetria | Próxima execução | Não | Baixo, funciona em qualquer plataforma |
| **Nível de gatilho** (v1 para n8n) | O Cockpit chama a API da plataforma de origem e desativa o agente. No n8n: `POST /api/v1/workflows/{id}/deactivate`, escopo `workflow:activate` | Segundos | Não | Médio, exige credencial de escrita do cliente |
| **Nível de chamada** (v2) | Gateway de LLM bloqueia a requisição ao provedor | Imediata | Sim | Alto, vira caminho crítico de disponibilidade |

Recomendação: v1 entrega cooperativo mais nível de gatilho, e a UI é honesta sobre a diferença. "Pausar" significa que nenhuma execução nova começa, e não que a conversa que está no ar morre no meio. Prometer hard stop instantâneo sem gateway é criar expectativa que a arquitetura não sustenta.

### 7.2 Matriz de capacidades por conector

O manifesto de cada conector declara o que sabe fazer, e a UI só mostra o botão onde ele existe:

```yaml
capabilities: [telemetry, pause, resume, budget_enforce]
```

| Conector | telemetry | pause | resume | budget_enforce |
|---|---|---|---|---|
| n8n (webhook + API) | sim | sim (deactivate) | sim | via pause |
| n8n (só webhook, sem API key) | sim | cooperativo | cooperativo | via pause |
| Leavo.ai | sim | sim (API própria) | sim | via pause |
| HTTP genérico / SDK | sim | cooperativo | cooperativo | via pause |
| Gateway LLM (v2) | sim | sim | sim | bloqueio real |

### 7.3 Budget em tempo quase real

O rollup diário não serve para hard stop. O contador precisa ser incremental:

1. Worker de ingestão soma custo em contador Redis por `(tenant, escopo, período)` a cada evento processado
2. Ao cruzar `warn_pct` (default 80%), dispara alerta e marca `budget_state = warning`
3. Ao cruzar 100%, cria um `control_action` conforme a política: `notify`, `pause` ou `pause_with_approval`
4. Reconciliação: o rollup noturno corrige o contador contra a verdade do Postgres, e divergência acima de 2% gera tarefa no console StartU

Latência realista fim a fim: segundos a poucos minutos, dependendo da porta de ingestão. Deixar isso explícito no contrato com o cliente.

### 7.4 Entidades adicionais

```sql
agent_control_state(agent_id, tenant_id,
                    desired_state enum(running,paused),
                    actual_state enum(running,paused,unknown),
                    reason, changed_by, last_sync_at, last_error)

control_actions(id, tenant_id, agent_id, action enum(pause,resume,sync),
                trigger enum(manual,budget,alert_rule,startu),
                requested_by, reason, status enum(queued,running,done,failed),
                attempts int, result jsonb, created_at, completed_at)

alert_rules(... channels jsonb)   -- ver seção 2.3
budget_counters(tenant_id, scope, scope_id, period_start,
                cost_brl numeric, updated_at)   -- espelho persistente do Redis
```

Toda ação de controle é idempotente, tem retry com backoff, e grava em `audit_log` com ator, motivo e estado anterior.

### 7.5 Canais de alerta

E-mail, WhatsApp (usando a própria infraestrutura Leavo.ai, que já está de pé), Slack, Microsoft Teams e webhook genérico. Regras: `error_rate` acima de X em janela Y, custo acima de Z, latência p95 acima de W, silêncio (agente sem executar há N horas, que costuma ser o incidente mais caro e o menos percebido) e evento de budget.

### 7.6 O risco novo que isso cria

Guardar a API key do n8n do cliente é guardar credencial de **escrita** na infraestrutura dele. Regras não negociáveis:
- Cofre separado do banco de aplicação, com criptografia envelope (KMS) e chave por tenant
- Escopo mínimo na chave: `workflow:read`, `workflow:activate`, `execution:read`. Nada além
- Consentimento explícito registrado no momento da conexão, com texto claro do que a StartU poderá fazer
- Pausa automática por budget exige política ativada pelo `tenant_admin`, nunca ligada por default
- Toda ação de controle notifica o admin do tenant, mesmo quando automática
- Kill switch global no console StartU para desligar enforcement automático em todos os tenants

---

## 8. Segurança, privacidade e LGPD

Não é seção de rodapé: o Cockpit vai receber conteúdo de conversas de clientes finais.

- Chaves de ingestão armazenadas apenas como hash (Argon2), prefixo visível para identificação, rotação e revogação por conexão
- HMAC obrigatório com janela de replay de 5 minutos
- Rate limit por chave e por tenant, com quota configurável
- Mascaramento no ingest, antes da persistência: CPF, CNPJ, telefone, e-mail, cartão. Configurável por tenant, com opção de não persistir payload nenhum (`payload_mode: none | masked | full`)
- Retenção por tenant: payloads com TTL curto (30 a 90 dias), métricas agregadas para sempre
- Endpoint de exclusão por `end_user_ref` para atender pedido de titular
- RLS no Postgres além do filtro de aplicação
- Audit log imutável de toda ação mutante, com ator, IP e diff
- Contrato: DPA e definição clara de que a StartU é operadora, o cliente é controlador

---

## 9. Fases de entrega

Estrutura no formato AI Sprint (Debug, Design, Deploy).

**Fase 0: Debug (1 semana)**
Mapear 3 agentes reais em produção (um n8n, um Leavo, um nativo) e catalogar o que cada um consegue emitir hoje. Validar o schema canônico contra dados reais antes de escrever código de banco.

**Fase 1: MVP interno com controle, StartU configura (6 a 8 semanas)**
Tenancy, auth, RBAC completo, ingest webhook, connector n8n pull, motor de preços, rollups diários, portal com Overview, Agentes, Run detail e Custos, console StartU.
Mais o bloco de controle confirmado no escopo: `agent_control_state` e `control_actions`, pausa e retomada via adapter n8n e via modo cooperativo, contadores de budget em tempo quase real, políticas de budget com warn e hard stop, motor de alertas com e-mail e WhatsApp.
O prazo subiu de 4 a 6 para 6 a 8 semanas por causa desse bloco. Ele traz fila com retry, idempotência de ação, cofre de credenciais de escrita e superfície de auditoria, que é a parte cara.

**Fase 2: Self-serve (3 a 4 semanas)**
Catálogo declarativo de conectores, wizard com verificação ao vivo, convites de membros, `agent_access` na UI, canais de alerta restantes, export de relatório.

**Fase 3: Escala e plataforma (contínuo)**
Gateway LLM, endpoint OTLP, SDKs, white label por tenant, faturamento de consumo, SSO.

Critérios de saída da Fase 1: um cliente real consegue abrir o painel, ver seus agentes com custo correto do mês e abrir a execução que falhou ontem. Se isso funciona, o produto existe.

---

## 10. Kickoff no Claude Code

### Estrutura de repositório proposta
```
cockpit/
  apps/
    web/          Next.js 15, portal cliente + console StartU
    ingest/       Hono, endpoints públicos de ingestão
    worker/       consumidores de fila, rollups, alertas
  packages/
    db/           schema Drizzle, migrations, seeds
    core/         domínio: pricing, normalizers, RBAC, tipos do evento canônico
    connectors/   manifestos + normalizers por plataforma
    ui/           design system compartilhado
  docs/
    ARCHITECTURE.md  (este documento)
    EVENT_SCHEMA.md
```

### Ordem de execução sugerida (cada item é um PR)
1. Scaffold do monorepo, Drizzle, migrations iniciais, seed de tenant e usuário
2. `packages/core`: tipos do evento canônico + validação Zod + testes de normalização
3. Auth e tenancy no portal, com RBAC e RLS, testes de isolamento entre tenants
4. Ingest service: auth por chave, HMAC, idempotência, enfileiramento, testes de contrato
5. Worker: normalize, pricing engine, persistência, rollup diário
6. Connector n8n pull, com fixtures de execução real
7. Portal: Overview, lista de agentes, detalhe do agente, run detail
8. Módulo de custos e export
9. Contadores de budget em tempo quase real, políticas e motor de alertas
10. Control plane: `control_actions`, adapter n8n (activate/deactivate), modo cooperativo, cofre de credenciais
11. Console StartU e impersonation auditada
12. Catálogo declarativo de conectores e wizard

### Regras não negociáveis para o agente de código
- Nenhuma query sem `tenant_id`. Teste automatizado que falha se aparecer
- Nenhum payload bruto em coluna de Postgres
- Toda ação mutante grava `audit_log`
- Repositório de dados atrás de interface, sem SQL espalhado em componentes
- Ingest responde 202 em menos de 100ms, processamento sempre assíncrono
- Testes de integração para o pipeline completo (webhook até rollup) desde o PR 4

---

## 11. Decisões

**Fechadas**
- Escopo da v1: observabilidade e custo, com pausar agente, hard stop de budget e alertas. Enforcement cooperativo mais nível de gatilho, gateway fica para a v2 (seção 7)

**Em aberto**
1. Base tecnológica: recomendação é build próprio com reaproveitamento do catálogo de preços, comparação completa na seção 1
2. O Cockpit é entregue como parte do contrato de consultoria ou vira SaaS cobrado à parte, o que muda a necessidade de billing na Fase 2
3. Marca e domínio (Cockpit é placeholder)
4. Se haverá markup sobre o consumo de tokens revendido ao cliente
5. Cliente piloto da Fase 1, que define quais conectores entram primeiro
