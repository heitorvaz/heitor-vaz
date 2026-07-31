# Cockpit

Plano de controle multi-tenant de observabilidade e FinOps para agentes de IA.

O sistema **não executa agentes**. Eles rodam na infraestrutura do cliente (n8n, Leavo.ai, código próprio) e reportam telemetria para cá. O sistema consolida, precifica, audita, alerta e pode pausar esses agentes.

- Contexto permanente e regras não negociáveis: [`CLAUDE.md`](./CLAUDE.md)
- Especificação, que é a fonte da verdade: [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)
- Fila de trabalho, um PR por item: [`docs/BACKLOG.md`](./docs/BACKLOG.md)

`cockpit` é o identificador técnico interno. O nome comercial ainda não está definido, então nenhum nome visível fica escrito direto no código: tudo passa por `packages/core/src/brand.ts` e pelas variáveis `NEXT_PUBLIC_APP_NAME` e `APP_DOMAIN`.

## Pré-requisitos

- Node.js 22 ou superior
- pnpm 10 (`corepack enable && corepack prepare pnpm@10.33.0 --activate`)
- Docker com Compose, para subir Postgres e Redis locais

## Setup local, passo a passo

1. Instale as dependências:

   ```bash
   pnpm install
   ```

2. Crie o seu arquivo de ambiente a partir do exemplo. Ele fica na raiz do repositório e é o único arquivo de env do monorepo:

   ```bash
   cp .env.example .env
   ```

   Os valores padrão já apontam para o Postgres e o Redis do `docker-compose.yml`, então normalmente não é preciso editar nada.

3. Suba a infraestrutura local:

   ```bash
   pnpm infra:up
   ```

   Isso sobe Postgres na porta 5432 e Redis na 6379, e só devolve o terminal quando os dois passam no health check.

4. Prepare o banco:

   ```bash
   pnpm db:reset
   ```

   O comando derruba o schema `public`, aplica as migrations e roda o seed.

5. Suba os três serviços:

   ```bash
   pnpm dev
   ```

   | Serviço | Endereço              | O que é                                |
   | ------- | --------------------- | -------------------------------------- |
   | web     | http://localhost:3000 | Portal do cliente e console StartU     |
   | ingest  | http://localhost:3001 | Endpoint público de ingestão           |
   | worker  | sem porta             | Consumidor da fila, normalize e rollup |

   Para conferir que está tudo no ar:

   ```bash
   curl http://localhost:3001/health
   curl http://localhost:3000/api/trpc/health.ping
   ```

## Comandos

| Comando            | O que faz                                     |
| ------------------ | --------------------------------------------- |
| `pnpm dev`         | Sobe web, ingest e worker em paralelo         |
| `pnpm build`       | Build de produção de todos os pacotes         |
| `pnpm typecheck`   | `tsc --noEmit` em todos os pacotes            |
| `pnpm test`        | Vitest em todos os pacotes                    |
| `pnpm lint`        | ESLint no monorepo inteiro                    |
| `pnpm format`      | Prettier com escrita                          |
| `pnpm infra:up`    | Sobe Postgres e Redis                         |
| `pnpm infra:down`  | Derruba os containers, preservando os volumes |
| `pnpm infra:nuke`  | Derruba os containers e apaga os volumes      |
| `pnpm db:generate` | Gera uma migration a partir do schema Drizzle |
| `pnpm db:migrate`  | Aplica as migrations pendentes                |
| `pnpm db:seed`     | Roda o seed de desenvolvimento                |
| `pnpm db:reset`    | Derruba, migra e roda o seed                  |
| `pnpm db:studio`   | Abre o Drizzle Studio                         |

Antes de abrir qualquer PR: `pnpm typecheck && pnpm test`.

## Estrutura

```
apps/
  web/          Next.js 15 App Router, portal do cliente e console StartU
  ingest/       Hono, endpoints públicos de ingestão
  worker/       BullMQ, normalize, pricing, persistência, rollups e alertas
packages/
  core/         domínio puro: evento canônico, pricing, RBAC, normalizers
  db/           schema Drizzle, migrations e seeds
  connectors/   manifestos e normalizers por plataforma
  ui/           design system compartilhado
  tsconfig/     configurações TypeScript compartilhadas
docs/
  ARCHITECTURE.md
  BACKLOG.md
```

Os pacotes internos são consumidos direto do TypeScript, sem etapa de build própria. O portal os declara em `transpilePackages`, e ingest e worker rodam por `tsx` no desenvolvimento e por `tsup` no build.

## Estado atual

PRs 1 a 4 do backlog concluídos.

- `packages/core`: evento canônico, normalizer genérico HTTP, motor de preços e RBAC. Domínio puro, com um teste que falha se alguém importar framework ali dentro
- `packages/db`: tenancy completa com RLS ativada e forçada, `TenantContext`, repositórios e o gatilho de `max_admins`
- `apps/ingest`: `POST /v1/ingest/events` com chave Argon2, HMAC com janela de replay, idempotência, rate limit, auto-provisionamento e OpenAPI em `/openapi.json`
- `apps/web`: login por magic link do Supabase Auth, retorno do convite e banner de impersonation. As telas de produto começam no PR 7
- `apps/worker` conecta na fila sem nenhum handler registrado. O pipeline é o PR 5

### Enviando um evento

A chave é mostrada uma única vez, na criação. A assinatura cobre `${timestamp}.${corpo}`:

```bash
BODY='{"event_id":"evt_1","type":"run.finished","ts":"2026-07-27T14:03:11.220Z",
       "agent":{"key":"sdr-inbound","platform":"n8n"},"run":{"id":"exec_1","status":"success"}}'
TS=$(date +%s000)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$HMAC_SECRET" -hex | cut -d' ' -f2)

curl -X POST http://localhost:3001/v1/ingest/events \
  -H "Authorization: Bearer $INGEST_KEY" \
  -H "X-Cockpit-Timestamp: $TS" \
  -H "X-Cockpit-Signature: $SIG" \
  -H 'Content-Type: application/json' \
  -d "$BODY"
```

O segredo de HMAC é derivado da própria chave por HKDF, então não há um segundo segredo para guardar. Ver a nota no PR 4 abaixo.

### Contas do seed

`pnpm db:seed` cria um tenant `acme` com três contas, suficientes para exercitar a regra de visibilidade:

| Conta               | Papel  | O que enxerga                 |
| ------------------- | ------ | ----------------------------- |
| `admin@acme.test`   | admin  | os dois agentes               |
| `member@acme.test`  | member | apenas `sdr-inbound`          |
| `staff@startu.test` | staff  | cross-tenant, pode impersonar |

### Testes de integração

Os testes de RLS em `packages/db` rodam contra o Postgres de verdade, porque não existe forma honesta de provar isolamento sem banco. Suba a infra e migre antes:

```bash
pnpm infra:up && pnpm db:reset && pnpm test
```

Sem banco de pé a suíte é pulada com aviso explícito no terminal, nunca silenciosamente.

### Autenticação

O login usa Supabase Auth por magic link. Preencha `NEXT_PUBLIC_SUPABASE_URL` e `NEXT_PUBLIC_SUPABASE_ANON_KEY` no `.env`. Sem esses valores a aplicação sobe normalmente e a tela de login diz o que falta, em vez de fingir que funciona.

O `users.id` do nosso banco é o mesmo id do Supabase Auth. É isso que faz `request.jwt.claims->>'sub'`, que é o que `auth.uid()` lê, casar com as políticas de RLS.

## Convenções

- Migrations sempre por Drizzle, nunca SQL manual no Supabase Studio
- Datas em UTC no banco, conversão para America/Sao_Paulo só na apresentação
- Dinheiro em `numeric`, nunca em `float`
- Código, nome de variável, tabela e commit em inglês. Comentário e texto de UI em português do Brasil
- Commits em Conventional Commits
