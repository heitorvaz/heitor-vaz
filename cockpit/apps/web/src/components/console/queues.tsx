import Link from 'next/link';
import type { ParsingErrorRow, UnpricedQueue } from '@cockpit/db';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { formatDateTime, formatInteger, formatSince, formatTokens } from '@/lib/format';

/**
 * Fila de modelos sem preco (ARCHITECTURE.md secao 6).
 *
 * Cada linha e uma entrada que falta no catalogo, e o botao leva direto ao formulario
 * ja preenchido com provedor e modelo. O caminho inteiro, da fila ao preco cadastrado,
 * cabe em dois cliques, porque modelo novo sai toda semana e essa fila e rotina, nao
 * defeito (DESIGN_BRIEF.md secao 9.1).
 */
export function UnpricedModelsQueue({
  fila,
  dias,
}: {
  readonly fila: UnpricedQueue;
  readonly dias: number;
}) {
  if (fila.models.length === 0 && fila.runsWithoutModel === 0) {
    return (
      <EmptyState
        title="Nenhum modelo sem preco nos ultimos dias"
        description={`Toda execucao com passo de modelo dos ultimos ${dias} dias foi precificada pelo catalogo. Quando um modelo novo aparecer, ele cai aqui automaticamente.`}
      />
    );
  }

  return (
    <>
      {fila.models.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[42rem] text-sm">
            <thead>
              <tr className="text-muted-foreground border-b text-left text-xs">
                <th className="py-2 pr-4 font-medium">Provedor e modelo</th>
                <th className="py-2 pr-4 text-right font-medium">Execucoes</th>
                <th className="py-2 pr-4 text-right font-medium">Clientes</th>
                <th className="py-2 pr-4 text-right font-medium">Tokens</th>
                <th className="py-2 pr-4 font-medium">Visto por ultimo</th>
                <th className="py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-border divide-y">
              {fila.models.map((linha) => (
                <tr key={`${linha.provider ?? 'sem-provedor'}/${linha.model ?? 'sem-modelo'}`}>
                  <td className="py-2.5 pr-4">
                    <span className="font-medium">{linha.model ?? 'modelo nao informado'}</span>
                    <span className="text-muted-foreground">
                      {' '}
                      · {linha.provider ?? 'provedor nao informado'}
                    </span>
                  </td>
                  <td className="tabular py-2.5 pr-4 text-right">{formatInteger(linha.runs)}</td>
                  <td className="tabular py-2.5 pr-4 text-right">{formatInteger(linha.tenants)}</td>
                  <td className="tabular py-2.5 pr-4 text-right">
                    {formatTokens(linha.tokensIn + linha.tokensOut)}
                  </td>
                  <td className="py-2.5 pr-4 text-xs">{formatSince(linha.lastSeenAt)}</td>
                  <td className="py-2.5 text-right">
                    {linha.provider === null || linha.model === null ? (
                      <span className="text-muted-foreground text-xs">
                        sem par provedor e modelo
                      </span>
                    ) : (
                      <Link
                        href={`/admin/precos?provider=${encodeURIComponent(linha.provider)}&model=${encodeURIComponent(linha.model)}`}
                        className="text-accent text-sm font-medium whitespace-nowrap underline underline-offset-4"
                      >
                        Cadastrar preco
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {fila.runsWithoutModel > 0 && (
        <p className="text-muted-foreground mt-4 max-w-prose text-sm">
          Alem dessas, {formatInteger(fila.runsWithoutModel)} execucao(oes) ficaram sem preco sem
          trazer nenhum passo de modelo. Elas nao cabem no agrupamento por provedor e modelo, e
          cadastrar preco nao resolve o caso: a origem precisa passar a reportar o bloco de uso.
        </p>
      )}
    </>
  );
}

/**
 * Fila de eventos com erro de parsing (ARCHITECTURE.md secao 6).
 *
 * A tela mostra motivo, cliente, conexao e a **referencia** do payload em object
 * storage. O payload em si nao passa por aqui: ele nunca esteve em coluna do Postgres
 * (CLAUDE.md secao 4, regra 3) e ler o objeto e outro caminho, com a autorizacao que ele
 * exige.
 */
export function ParsingErrorsQueue({
  eventos,
  dias,
}: {
  readonly eventos: readonly ParsingErrorRow[];
  readonly dias: number;
}) {
  if (eventos.length === 0) {
    return (
      <EmptyState
        title="Nenhum evento com erro de processamento"
        description={`Todo evento recebido nos ultimos ${dias} dias foi processado. Um evento so cai aqui depois de esgotar as tentativas ou de falhar de forma que nenhuma tentativa resolveria.`}
      />
    );
  }

  return (
    <ul className="divide-border divide-y border-y">
      {eventos.map((evento) => (
        <li key={evento.id} className="py-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{evento.tenantName}</span>
            <Badge tone="neutro">{evento.eventType}</Badge>
            {!evento.signatureOk && <Badge tone="critico">assinatura invalida</Badge>}
          </div>

          <p className="text-danger mt-1 max-w-prose text-sm break-words">{evento.error}</p>

          <p className="text-muted-foreground mt-1 text-xs">
            {formatDateTime(evento.receivedAt)} · conexao {evento.connectionName ?? 'sem nome'} ·
            evento {evento.externalEventId}
            {evento.agentKey !== null && <> · agente {evento.agentKey}</>}
          </p>

          <p className="text-muted-foreground mt-1 text-xs">
            {evento.payloadRef === null
              ? 'Payload nao guardado: este cliente esta configurado para nao reter conteudo.'
              : `Payload em object storage: ${evento.payloadRef}`}
          </p>
        </li>
      ))}
    </ul>
  );
}
