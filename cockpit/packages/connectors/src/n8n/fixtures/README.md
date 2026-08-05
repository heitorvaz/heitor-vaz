# Fixtures do n8n

Respostas de `GET /api/v1/executions?includeData=true` da API publica do n8n.

## Procedencia

Estas fixtures **nao** foram capturadas de uma instancia n8n em execucao: nao havia
instancia disponivel para chamar quando o connector foi escrito. Elas foram construidas a
partir do contrato publico documentado da API (envelope `{ data, nextCursor }`, entidade
de execucao com `id`, `workflowId`, `mode`, `status`, `finished`, `startedAt`, `stoppedAt`,
`waitTill`, `retryOf`, `retrySuccessId`, `customData` e `data`, e o `IRunExecutionData` com
`resultData.runData` mapeando nome do no para a lista de execucoes daquele no).

Isso e uma divergencia consciente da regra de "fixture real" do `CLAUDE.md` secao 6 e esta
registrada como ressalva no PR. Na primeira instancia real conectada, o caminho de
verificacao e capturar a resposta bruta, salvar aqui por cima e rodar a suite: o que quebrar
aponta exatamente onde o contrato presumido diverge do real.

## O que cada arquivo exercita

| arquivo                  | serve para                                                                                                                                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `executions-page-1.json` | pagina mais recente, com `nextCursor`. Traz uma execucao concluida (com `workflowData`, que permite classificar o tipo de cada span) e uma que falhou (com `resultData.error` e o no culpado)                                |
| `executions-page-2.json` | pagina seguinte, sem `nextCursor`. A execucao vem com `data` **como string JSON**, que e como algumas versoes do n8n respondem, e sem `workflowData`, que e como as versoes que nao anexam a definicao do workflow respondem |
| `execution-running.json` | execucao ainda em andamento, com `stoppedAt` nulo e `runData` parcial. Prova que passo parcial nao vira span                                                                                                                 |

## Campos que o connector deliberadamente nao usa

- **token e custo**: a API nao expoe consumo de token, entao nenhum bloco `usage` e
  produzido e o run fica em `pricing_source = unpriced`. Ver o cabecalho de `normalize.ts`
- **`data.executionData`**: estado interno da maquina de execucao (pilha de nos, dados em
  espera). Nao descreve o que aconteceu, e sim o que faltava acontecer
