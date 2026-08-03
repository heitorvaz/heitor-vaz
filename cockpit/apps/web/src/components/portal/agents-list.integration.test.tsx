import { afterAll, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Sql } from 'postgres';
import { createConnection } from '@cockpit/db';
import { databaseAvailable } from '@cockpit/db/testing/database-available';
import {
  cleanupCreated,
  contextFor,
  createAgent,
  createMembership,
  createTenant,
  createUser,
  grantAgentAccess,
} from '@cockpit/db/testing/fixtures';
import { createCaller } from '@/server/trpc/root';
import { AgentsList } from './agents-list';

/**
 * Criterio de aceite do PR 7: member logado ve apenas os agentes liberados, admin ve
 * todos.
 *
 * O teste vai do banco ate o HTML entregue. Ele monta dois atores reais, chama o mesmo
 * router que a tela chama, com RLS ligada, e renderiza o mesmo componente que a rota
 * renderiza. O que se afirma no fim e sobre a marcacao entregue ao navegador, e nao
 * sobre um valor intermediario: a chave do agente restrito **nao aparece no HTML** do
 * member.
 *
 * Isso e deliberadamente mais forte do que checar o retorno da consulta. Uma tela pode
 * receber a lista certa e ainda assim vazar o nome do agente num rodape, num titulo ou
 * num atributo; a asercao sobre a marcacao pega esse caso, e a asercao sobre o array
 * nao pegaria.
 *
 * O que este teste nao cobre, e nao finge cobrir: o fluxo de login em si. O magic link
 * do Supabase exige uma instancia real para emitir o cookie assinado, e nao existe
 * dublagem que prove alguma coisa sobre autenticacao. Sem banco, a suite e pulada com
 * aviso em vez de passar em silencio (CLAUDE.md secao 6).
 */

const temBanco = await databaseAvailable();
const suite = temBanco ? describe : describe.skip;

const sql: Sql = createConnection({ max: 4 });

afterAll(async () => {
  if (temBanco) {
    await cleanupCreated(sql);
  }

  await sql.end({ timeout: 5 });
});

suite('tela de agentes, recorte por permissao', () => {
  it('o agente restrito nao aparece no HTML entregue ao member, e aparece no do admin', async () => {
    const tenant = await createTenant(sql);
    const [admin, member] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' }),
    ]);

    const liberado = await createAgent(sql, { tenantId: tenant.id, key: 'cobranca-liberada' });
    await createAgent(sql, { tenantId: tenant.id, key: 'financeiro-restrito' });

    await grantAgentAccess(sql, { tenantId: tenant.id, agentId: liberado.id, userId: member.id });

    const htmlAdmin = await renderizarLista('admin');
    const htmlMember = await renderizarLista('member');

    expect(htmlAdmin).toContain('cobranca-liberada');
    expect(htmlAdmin).toContain('financeiro-restrito');

    expect(htmlMember).toContain('cobranca-liberada');
    expect(htmlMember).not.toContain('financeiro-restrito');

    async function renderizarLista(papel: 'admin' | 'member'): Promise<string> {
      const context = contextFor({
        tenantId: tenant.id,
        userId: papel === 'admin' ? admin.id : member.id,
        role: papel,
      });

      const caller = createCaller({ headers: new Headers(), tenant: context });
      const agentes = await caller.portal.agents({ days: 30 });

      return renderToStaticMarkup(<AgentsList agentes={agentes} dias={30} />);
    }
  });

  it('member sem nenhum agente liberado recebe um vazio que diz a quem pedir acesso', async () => {
    const tenant = await createTenant(sql);
    const [admin, member] = await Promise.all([createUser(sql), createUser(sql)]);

    await Promise.all([
      createMembership(sql, { tenantId: tenant.id, userId: admin.id, role: 'admin' }),
      createMembership(sql, { tenantId: tenant.id, userId: member.id, role: 'member' }),
    ]);

    await createAgent(sql, { tenantId: tenant.id, key: 'nada-liberado' });

    const context = contextFor({ tenantId: tenant.id, userId: member.id, role: 'member' });
    const caller = createCaller({ headers: new Headers(), tenant: context });
    const agentes = await caller.portal.agents({ days: 30 });

    expect(agentes).toHaveLength(0);

    const html = renderToStaticMarkup(<AgentsList agentes={agentes} dias={30} />);

    // Vazio aqui e o estado inicial, nao a excecao: um member pode continuar com zero
    // para sempre. Por isso o texto precisa dizer o que fazer, e nao so que nao ha nada
    // (DESIGN_BRIEF.md secao 10).
    expect(html).toContain('peca a um administrador');
  });

  it('procedure de dado sem sessao e recusado antes de tocar o banco', async () => {
    const caller = createCaller({ headers: new Headers(), tenant: null });

    await expect(caller.portal.agents({ days: 30 })).rejects.toThrow(/Sessao ausente/);
  });
});
