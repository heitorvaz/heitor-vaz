import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Sql } from 'postgres';
import { createConnection } from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import {
  cleanupCreated,
  createAgent,
  createMembership,
  createTenant,
  createUser,
} from '@cockpit/db/testing/fixtures';
import { createCaller } from '@/server/trpc/root';
import { TenantsList } from './tenants-list';
import { PricingCatalog } from './pricing-catalog';
import { ParsingErrorsQueue, UnpricedModelsQueue } from './queues';

/**
 * As telas do console, do banco ate o HTML entregue.
 *
 * Mesmo caminho de `components/portal/agents-list.integration.test.tsx`: ator real,
 * RLS ligada, o mesmo router que a rota chama, e a asercao sobre a **marcacao**. Isso e
 * mais forte do que checar o retorno da consulta, porque uma tela pode receber o dado
 * certo e ainda assim imprimir a coisa errada num rodape ou num atributo.
 *
 * O que se prova aqui, alem de a tela desenhar:
 *
 * - o vazio de cada tela diz o que fazer, e nao apenas que nao ha nada
 * - custo desconhecido nao vira `US$ 0,00` em nenhuma das superficies do console
 * - a fila de parsing entrega motivo e referencia, e nenhum payload
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });
const atores: string[] = [];

afterAll(async () => {
  if (temBanco) {
    if (atores.length > 0) {
      await sql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE cockpit_maintenance');
        await tx`DELETE FROM audit_log WHERE tenant_id IS NULL AND actor_id = ANY(${atores})`;
      });
    }

    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

function callerDe(userId: string): ReturnType<typeof createCaller> {
  return createCaller({ headers: new Headers(), tenant: null, console: { userId } });
}

suite('telas do console', () => {
  it('a lista de clientes mostra saude, volume e o custo do mes, nunca um MRR inventado', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const tenant = await createTenant(sql, { name: 'Cliente Sem Telemetria' });
    const admin = await createUser(sql);

    await createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' });
    await createAgent(sql, { tenantId: tenant.id, key: 'agente-parado' });

    const view = await callerDe(staff.id).console.tenants({ days: 30 });
    const html = renderToStaticMarkup(<TenantsList view={view} dias={30} />);

    expect(html).toContain('Cliente Sem Telemetria');
    expect(html).toContain('Custo do mes');
    // Cliente com agente e sem nenhuma execucao nao pode aparecer como saudavel.
    expect(html).toContain('sem telemetria');
    // Custo desconhecido tem rotulo proprio. Zero seria uma afirmacao que ninguem fez.
    expect(html).toContain('sem preco');
    expect(html).not.toContain('US$ 0,00');
    // A entrada da impersonation e um POST auditado, e nao um link.
    expect(html).toContain('/api/impersonation/start');
  });

  it('o catalogo de precos mostra a vigencia inteira, e sem preco cadastrado ele diz o que fazer', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const modelo = `modelo-tela-${randomUUID().slice(0, 8)}`;

    atores.push(staff.id);

    const vazio = renderToStaticMarkup(<PricingCatalog precos={[]} />);

    expect(vazio).toContain('Nenhum preco cadastrado');
    expect(vazio).toContain('/admin/filas');

    const caller = callerDe(staff.id);

    await caller.console.createModelPrice({
      provider: 'openai',
      model: modelo,
      effectiveFrom: '2026-01-01',
      inputPer1m: '0.40',
      outputPer1m: '1.60',
      cachedInputPer1m: null,
    });

    const precos = await caller.console.modelPricing({ model: modelo });
    const html = renderToStaticMarkup(<PricingCatalog precos={precos} />);

    expect(html).toContain(modelo);
    expect(html).toContain('2026-01-01');
    expect(html).toContain('vigente');
    // Tarifa de cache ausente e um estado proprio, distinto de zero.
    expect(html).toContain('sem tarifa de cache');

    await sql`DELETE FROM model_pricing WHERE model = ${modelo}`;
  });

  it('a fila de parsing entrega motivo e referencia, e nenhum payload', async () => {
    const staff = await createUser(sql, { isStartuStaff: true });
    const tenant = await createTenant(sql, { name: 'Cliente Com Evento Torto' });

    const conexao = await sql<{ id: string }[]>`
      INSERT INTO connections (tenant_id, connector_type, name)
      VALUES (${tenant.id}, 'http', 'webhook do n8n')
      RETURNING id
    `;

    await sql`
      INSERT INTO events_raw (
        tenant_id, connection_id, external_event_id, event_type, error, payload_ref, signature_ok
      )
      VALUES (
        ${tenant.id}, ${conexao[0]!.id}, ${`evt-${randomUUID()}`}, 'run.finished',
        'ZodError: run.status invalido', 'events/2026/08/evt.json', true
      )
    `;

    const eventos = await callerDe(staff.id).console.parsingErrors({ days: 30 });
    const html = renderToStaticMarkup(<ParsingErrorsQueue eventos={eventos} dias={30} />);

    expect(html).toContain('Cliente Com Evento Torto');
    expect(html).toContain('ZodError: run.status invalido');
    expect(html).toContain('webhook do n8n');
    expect(html).toContain('events/2026/08/evt.json');
    // O ponteiro aparece; o conteudo apontado por ele nunca passa por esta tela.
    expect(html).not.toContain('"run"');
  });

  it('as duas filas vazias explicam por que estao vazias', async () => {
    const semPreco = renderToStaticMarkup(
      <UnpricedModelsQueue fila={{ models: [], runsWithoutModel: 0 }} dias={30} />,
    );
    const semErro = renderToStaticMarkup(<ParsingErrorsQueue eventos={[]} dias={30} />);

    expect(semPreco).toContain('Nenhum modelo sem preco');
    expect(semPreco).toContain('30 dias');
    expect(semErro).toContain('Nenhum evento com erro');
  });

  it('execucao sem preco e sem passo de modelo aparece contada, e nao sumida', () => {
    const html = renderToStaticMarkup(
      <UnpricedModelsQueue fila={{ models: [], runsWithoutModel: 7 }} dias={30} />,
    );

    expect(html).toContain('7 execucao(oes) ficaram sem preco');
    expect(html).toContain('cadastrar preco nao resolve o caso');
  });

  it('o console vazio convida a provisionar o primeiro cliente', () => {
    const html = renderToStaticMarkup(
      <TenantsList
        view={{
          tenants: [],
          totals: {
            tenants: 0,
            runs: 0,
            runsError: 0,
            costUsd: null,
            costBrl: null,
            unpricedRuns: 0,
            monthCostUsd: null,
            monthCostBrl: null,
          },
        }}
        dias={30}
      />,
    );

    expect(html).toContain('Nenhum cliente provisionado ainda');
    expect(html).toContain('/admin/provisionar');
  });
});
