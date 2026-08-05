import { requireConsoleSession } from '@/server/console-session';
import { PeriodPicker, parsePeriodo } from '@/components/portal/period-picker';
import { ParsingErrorsQueue, UnpricedModelsQueue } from '@/components/console/queues';
import { SectionTitle } from '@/components/ui/panel';

/**
 * As duas filas do console (ARCHITECTURE.md secao 6).
 *
 * Ficam na mesma tela porque sao o mesmo tipo de trabalho: dado que chegou e nao virou
 * numero confiavel. A primeira produz custo desconhecido, a segunda produz execucao que
 * nunca apareceu. As duas terminam com alguem da StartU fazendo alguma coisa.
 */
export default async function FilasPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireConsoleSession();

  const params = await searchParams;
  const dias = parsePeriodo(params['dias']);

  const [semPreco, parsing] = await Promise.all([
    session.caller.console.unpricedModels({ days: dias }),
    session.caller.console.parsingErrors({ days: dias }),
  ]);

  return (
    <>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-xl font-semibold tracking-tight">Filas</h1>
        <PeriodPicker atual={dias} basePath="/admin/filas" />
      </div>

      <section className="mb-12">
        <SectionTitle hint="Enquanto o modelo nao estiver no catalogo, o custo dessas execucoes aparece como desconhecido para o cliente, nunca como zero.">
          Modelos sem preco
        </SectionTitle>
        <UnpricedModelsQueue fila={semPreco} dias={dias} />
      </section>

      <section>
        <SectionTitle hint="Evento recebido que nao pode ser processado. O conteudo bruto nao aparece aqui: so o motivo, os metadados e a referencia em object storage.">
          Eventos com erro de processamento
        </SectionTitle>
        <ParsingErrorsQueue eventos={parsing} dias={dias} />
      </section>
    </>
  );
}
