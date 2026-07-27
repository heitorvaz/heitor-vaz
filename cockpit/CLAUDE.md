# CLAUDE.md

Contexto permanente deste repositório. Leia antes de qualquer tarefa.

---

## 1. O que estamos construindo

Plano de controle multi-tenant de observabilidade e FinOps para agentes de IA, entregue como SaaS pela StartU aos seus clientes de consultoria.

O sistema **não executa agentes**. Os agentes rodam na infraestrutura do cliente (n8n, Leavo.ai, código próprio, outras plataformas) e **reportam telemetria** para cá. O sistema consolida, precifica, audita, alerta e pode pausar esses agentes.

Se em algum momento uma solução proposta envolver executar o agente do cliente dentro da nossa plataforma, ela está errada. Pare e pergunte.

Especificação completa em `docs/ARCHITECTURE.md`. Ela é a fonte da verdade. Divergência entre este arquivo e a spec: a spec vence, e você abre uma nota de divergência no PR.

## 2. Vocabulário do domínio

Use estes termos no código, sem sinônimos:

- **tenant**: a empresa cliente da StartU. Unidade de isolamento de dados
- **membership**: vínculo entre user e tenant, com papel (`admin`, `member`, `viewer`)
- **connection**: uma origem de dados configurada (uma instância n8n, uma conta Leavo, um endpoint HTTP)
- **agent**: entidade lógica observada. Um workflow n8n, um agente Leavo, um serviço próprio
- **run**: uma execução do agente
- **span**: um passo dentro do run (chamada de LLM, tool, HTTP, decisão)
- **connector**: manifesto declarativo que ensina o sistema a falar com uma plataforma
- **control action**: comando que o sistema envia de volta para a plataforma de origem (pausar, retomar)

Nunca use "company" (é do Paperclip), "project" (é do Langfuse), "workspace", "trace" ou "session" para se referir a essas entidades.

## 3. Marca

O nome comercial ainda **não está definido**. Identificador técnico interno: `cockpit`.

- Nenhuma string de marca hardcoded em componente, tabela, prefixo de chave, header HTTP ou nome de pacote
- Nomes visíveis vêm de `packages/core/src/brand.ts` e de `NEXT_PUBLIC_APP_NAME` / `APP_DOMAIN`
- Prefixo de chave de ingestão: `sk_live_` e `sk_test_`, sem marca

## 4. Regras não negociáveis

1. **Nenhuma query sem `tenant_id`.** Todo acesso a dado passa pelo repositório em `packages/db`, que recebe um `TenantContext`. SQL solto em componente ou rota é rejeitado
2. **RLS ativado em toda tabela com `tenant_id`**, mesmo com o filtro já na aplicação. Defense in depth
3. **Nenhum payload bruto em coluna de Postgres.** Input, output e prompt vão para object storage, referenciados por `*_ref`
4. **Toda ação mutante grava `audit_log`** com ator, IP, alvo e diff. Sem exceção
5. **Ingest responde 202 em menos de 100ms.** Processamento sempre assíncrono via fila
6. **Idempotência** em toda ingestão (`unique(connection_id, external_event_id)`) e em toda control action
7. **Segredo nunca em texto claro no banco de aplicação.** Chave de ingestão só como hash Argon2. Credencial de cliente (API key do n8n dele) em cofre separado com criptografia envelope
8. **Custo sempre com moeda e taxa congeladas no registro.** Histórico não pode mudar retroativamente quando o câmbio muda
9. **Nada de mock silencioso.** Se um dado não existe ainda, a UI mostra estado vazio explícito, nunca número inventado para "ficar bonito na tela"

## 5. Stack

- Monorepo pnpm + Turborepo, TypeScript estrito em tudo (`strict: true`, sem `any` sem comentário justificando)
- `apps/web`: Next.js 15 App Router, shadcn/ui, Tailwind, Recharts, tRPC
- `apps/ingest`: Hono, Zod, OpenAPI gerado
- `apps/worker`: BullMQ
- `packages/db`: Drizzle, migrations, seeds
- `packages/core`: domínio puro (evento canônico, pricing, RBAC, normalizers). Sem dependência de framework, sem import de Next ou de Hono
- `packages/connectors`: manifestos YAML + normalizers por plataforma
- Banco: Postgres (Supabase). Auth: Supabase Auth. Storage: R2. Fila: Redis

## 6. Testes

- Vitest para unidade e integração, Playwright para os fluxos críticos de UI
- **Obrigatório em todo PR que toca dado**: teste que prova isolamento entre tenants. Criar dois tenants, tentar ler o dado do outro, esperar vazio ou 403
- Pipeline de ingestão tem teste ponta a ponta desde o PR 4: POST no ingest, evento processado, run persistido, rollup atualizado
- Fixtures reais em `packages/connectors/*/fixtures/`. Nada de payload inventado para conector de plataforma existente

## 7. Convenções

- Migrations sempre por Drizzle, nunca SQL manual no Supabase Studio
- Datas em UTC no banco, conversão para America/Sao_Paulo só na apresentação
- Dinheiro em `numeric`, nunca em `float`
- Idioma: código, nome de variável, tabela e commit em inglês. Comentário e texto de UI em português do Brasil
- Commits em Conventional Commits
- Sem travessões (em dash) e sem emoji em qualquer texto visível ao usuário

## 8. Como trabalhar

- Um PR por item do backlog em `docs/BACKLOG.md`. Não junte itens
- Antes de escrever código, releia a seção da spec correspondente ao item
- Se a spec estiver ambígua ou você discordar dela, escreva a dúvida e **pare**. Não decida sozinho em cima de ambiguidade de domínio ou de segurança
- Ao terminar, rode `pnpm typecheck && pnpm test` e só então abra o PR
