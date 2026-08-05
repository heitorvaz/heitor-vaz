-- Identidade estavel de span, para trocar o snapshot por upsert.
--
-- O que estava errado: `replaceSpans` apagava todos os spans do run antes de gravar os
-- do evento atual. Com isso um `step.completed` atrasado, que carrega um passo so,
-- apagava a waterfall inteira que o `run.finished` ja tinha gravado. A ordem de chegada
-- de eventos de um mesmo run nao e garantida (fila com concorrencia, retentativa), entao
-- isso nao era caso raro.
--
-- Apagar e regravar era a saida possivel enquanto span nao tinha chave de negocio: `seq`
-- e ordem de exibicao dentro do run, e a origem pode repeti-lo ou omiti-lo. Estas duas
-- colunas dao a identidade que faltava:
--
-- - `source_event_id`: o `event_id` canonico do evento que originou o span. Ele ja e
--   unico por conexao (`events_raw.unique(connection_id, external_event_id)`) e e a
--   unidade de reprocessamento, entao e ele que diz quais spans um evento pode reescrever
-- - `source_index`: a posicao do passo dentro daquele evento. Nao e `seq`. `seq` vem da
--   origem, pode repetir e serve para ordenar a waterfall; `source_index` e a ordem do
--   passo no proprio payload, deterministica para o mesmo evento e unica dentro dele,
--   que e exatamente o que a identidade precisa
--
-- As duas sao anulaveis por causa do que ja esta gravado: span escrito antes desta
-- migration nao tem como saber de que evento veio. Ele continua legivel no run detail,
-- so nao participa do upsert.
ALTER TABLE spans ADD COLUMN source_event_id text;
--> statement-breakpoint
ALTER TABLE spans ADD COLUMN source_index integer;
--> statement-breakpoint

-- A unica carrega `started_at` por imposicao do particionamento, igual a de `runs`.
--
-- E por causa dessa imposicao que o repositorio NAO usa `ON CONFLICT` contra este
-- indice, e o motivo merece registro aqui, junto do DDL: o `started_at` de um span pode
-- mudar entre duas passadas do mesmo evento. Passo sem `started_at` proprio herda o do
-- run, e o `started_at` do run e o do primeiro evento que chegou, nao o deste. Se um
-- `run.started` com instante anterior chegar entre as duas passadas, o mesmo passo
-- reprocessado cai em outra chave, o `ON CONFLICT` nao dispara e a waterfall duplica. O
-- upsert por identidade em logica de aplicacao (`upsertSpans`) resolve os dois casos,
-- porque procura pela identidade sem prender o `started_at` e move a linha quando ele
-- mudou.
--
-- O indice fica assim mesmo: ele nao e o mecanismo do upsert, e a rede que segura
-- duplicata dentro da particao caso a busca por identidade falhe, e e o que documenta a
-- chave no schema. Parcial porque linha antiga tem `source_event_id` nulo e nao tem
-- identidade para defender.
CREATE UNIQUE INDEX spans_source_identity_key
  ON spans (tenant_id, run_id, source_event_id, source_index, started_at)
  WHERE source_event_id IS NOT NULL;
