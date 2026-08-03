# Briefing de design: plano de controle de agentes de IA

Documento de contexto para o trabalho de design da interface. Escrito por quem está construindo o backend, com o objetivo de dar ao design tudo o que ele precisa para não ter que adivinhar nada.

Leia inteiro antes de desenhar a primeira tela. As seções 5, 6 e 9 são as que mais mudam decisões visuais.

---

## 1. O que é o produto

Um plano de controle multi-tenant de **observabilidade e FinOps para agentes de IA**, entregue como SaaS pela StartU (consultoria de tecnologia e marketing) aos seus clientes.

A frase que define tudo: **o sistema não executa agentes**. Os agentes rodam na infraestrutura do cliente (n8n, Leavo.ai, código próprio, outras plataformas) e **reportam telemetria** para cá. O sistema consolida, precifica, audita, alerta e pode pausar esses agentes.

Isso tem consequência direta no design. A interface nunca é o lugar onde o agente é criado, editado ou executado. Ela é o lugar onde ele é **observado e governado**. Não existe botão de "criar agente" nem editor de fluxo. Existe "conectar uma origem" e, a partir daí, os agentes aparecem sozinhos.

### O problema real do cliente

Hoje a StartU entrega agentes espalhados em vários runtimes. O cliente não tem visibilidade unificada de:

1. Quais agentes existem e o que cada um faz
2. Quanto cada agente está rodando (volume, sucesso, latência)
3. Quanto cada agente está custando (tokens, modelo, provedor, custo em BRL)
4. O que aconteceu dentro de uma execução específica quando algo deu errado

### A frase que renova contrato

O diferencial comercial não é o gráfico de latência. É esta frase, e a interface existe para produzi-la:

> "Este agente custou R$ 412 no mês e gerou 88 leads qualificados. R$ 4,68 por lead."

Nenhuma ferramenta genérica de observabilidade de LLM entrega isso, porque elas não sabem o que é um lead qualificado no negócio do cliente. Nós sabemos, porque o cliente nos manda esse dado num bloco chamado `business` dentro de cada evento.

**Implicação de design**: custo sozinho é commodity. Custo ao lado de resultado de negócio é o produto. Sempre que houver espaço para mostrar custo, pergunte se dá para mostrar custo por resultado.

---

## 2. Quem usa, e o que cada um pode ver

Três níveis de identidade, não dois. Isso é estrutural e aparece na interface.

| Papel | Escopo | O que vê |
| --- | --- | --- |
| `startu_staff` | Cross-tenant | Tudo, em todos os clientes. Tem um console separado. Pode assumir a identidade de um cliente (impersonation) |
| `tenant_admin` | Um cliente, tipicamente 1 pessoa | Todos os agentes do cliente, custos consolidados, convida membros, cria conexões, define budgets |
| `tenant_member` | Um cliente | **Apenas** os agentes aos quais tem acesso explícito |
| `tenant_viewer` | Um cliente | Igual ao member, mas somente leitura. Pode ter custo escondido, se o admin configurar |

A regra de "1 admin por cliente" é de negócio, não estrutural: é configurável por cliente (`max_admins`, default 1).

### A regra de visibilidade que mais afeta a UI

Um member enxerga um agente se **qualquer uma** destas três coisas for verdadeira:

- tem acesso direto concedido àquele agente
- pertence a um time que tem acesso àquele agente
- é o dono (`owner`) daquele agente

Consequência: **a mesma tela mostra conteúdos radicalmente diferentes para pessoas diferentes**. O admin abre "Agentes" e vê 40. O member abre a mesma tela e vê 3. O design não pode assumir densidade. Uma lista de 3 itens e uma de 400 precisam funcionar bem.

Consequência dois: um member pode acabar com **zero** agentes visíveis se ninguém liberou nada para ele. Esse estado vazio não é erro, é comum no primeiro dia, e precisa dizer o que fazer ("peça acesso ao administrador da sua conta").

### Impersonation

Quando alguém da StartU está agindo dentro da conta de um cliente, existe um **banner permanente** no topo, não dispensável, avisando disso. O risco que ele mitiga é real: alguém esquecer que está dentro da conta de outra empresa e tomar uma ação achando que é ambiente interno.

O banner já existe implementado, em âmbar. Fica preso no topo, tem o nome do cliente e um botão de encerrar sessão. O design pode redesenhá-lo, mas as três propriedades são inegociáveis: permanente, não fechável, impossível de ignorar.

---

## 3. Vocabulário: use exatamente estas palavras

Isto vale para o texto da interface, não só para o código. O time tem um glossário fechado e sinônimo confunde suporte.

| Termo | Significa |
| --- | --- |
| **tenant** / conta | A empresa cliente da StartU. Unidade de isolamento |
| **membership** | Vínculo entre pessoa e conta, com papel |
| **connection** / conexão | Uma origem de dados configurada: uma instância n8n, uma conta Leavo, um endpoint HTTP |
| **agent** / agente | A entidade observada. Um workflow n8n, um agente Leavo, um serviço próprio |
| **run** / execução | Uma execução do agente |
| **span** / passo | Um passo dentro da execução: chamada de LLM, tool, HTTP, decisão |
| **connector** / conector | O manifesto que ensina o sistema a falar com uma plataforma |
| **control action** | Comando enviado de volta para a plataforma de origem: pausar, retomar |

Palavras **proibidas** na interface, porque pertencem a outros produtos e criam confusão: "company", "project", "workspace", "trace", "session".

---

## 4. A marca não existe ainda

Este é o ponto que mais restringe o visual, e é uma restrição de verdade, não uma preferência.

**O nome comercial do produto ainda não foi definido.** `cockpit` é apenas o identificador técnico interno e nunca deve aparecer na tela.

O que isso significa na prática:

- Nenhuma string de marca escrita direto num componente. Todo nome visível vem de variável de ambiente (`NEXT_PUBLIC_APP_NAME`)
- O logo é um espaço reservado. Desenhe o layout para acomodar um logotipo que ainda não existe, em proporções razoáveis, e não construa nada que dependa de uma forma específica
- Nenhuma paleta pode assumir uma cor de marca. A paleta atual usa tokens neutros do shadcn/ui em OKLCH, justamente para ser trocável depois
- **Fase 3 do roadmap prevê white label por cliente**, ou seja, o mesmo app com a marca do cliente. Vale desenhar já sabendo que cor primária e logo serão variáveis

O que o design **pode** definir livremente: tipografia, densidade, hierarquia, sistema de espaçamento, comportamento de componente, linguagem visual de gráfico. Só não pode fixar identidade de marca.

Uma boa entrega aqui seria um sistema que funciona bem em cinza neutro e continua funcionando quando alguém injetar uma cor primária arbitrária.

---

## 5. Idioma, tom e regras de escrita

### Regras duras

- **Português do Brasil** em toda a interface
- **Sem travessões (em dash)** em nenhum texto visível. É regra explícita do projeto, e coincide com a disciplina editorial adotada: travessão quase sempre esconde uma decisão de pontuação que não foi tomada. Use vírgula, dois pontos, ponto ou parênteses, de propósito
- **Sem emoji** em nenhum texto visível
- Números em formato brasileiro: `R$ 1.234,56`, `1.234` execuções
- Datas convertidas para America/Sao_Paulo na apresentação. No banco tudo é UTC, mas o usuário nunca vê UTC
- Moeda: o custo real vem em USD (é assim que os provedores de LLM cobram) e é convertido para BRL com a taxa congelada no dia da execução. **As duas moedas importam**, e o design precisa decidir como mostrar isso sem poluir

### Tom

Direto, técnico sem ser hostil, honesto sobre limitação. O público é gestor de operação e pessoa técnica de empresa média, não desenvolvedor de plataforma.

Assuma competência de quem lê. Nada de preâmbulo defensivo, nada de explicar o óbvio antes de dizer a coisa.

### Palavras banidas na interface

Marketing oco não sobrevive a uma tela que fala de dinheiro do cliente. Não use, em português nem em inglês:

- "poderoso", "robusto", "sem esforço", "revolucionário", "inteligente" como adjetivo de si mesmo
- "otimize", "potencialize", "eleve", "transforme" quando o botão faz uma coisa concreta que dá para nomear
- "simplesmente", "apenas", "é só" antes de uma instrução. Se fosse simples a pessoa não estaria lendo aquilo
- "em resumo", "além disso", "ademais" como conectores de parágrafo

Troque adjetivo por consequência concreta. "Este agente é caro" não diz nada. "R$ 412 no mês, 3 vezes a média dos outros" diz.

### O teste da marca trocada

Pegue qualquer texto da interface e substitua o nome do produto pelo de um concorrente. **Se nada ficar falso, o texto não está dizendo nada** e precisa ser reescrito.

Isso vale em dobro aqui, porque a marca ainda não existe: se o texto só funciona com um nome bonito na frente, ele não funciona.

---

## 6. As telas

### Portal do cliente

#### Overview

O primeiro que a pessoa vê ao entrar. Precisa responder "está tudo bem?" em três segundos.

Conteúdo definido pela especificação:

- Cards: execuções, taxa de sucesso, custo do mês contra o budget, custo por execução, agentes ativos
- Série temporal de execuções e de custo
- Top 5 agentes por custo e Top 5 por erro

Observações que afetam o desenho:

- Custo contra budget só existe se o cliente configurou um budget. Sem budget, esse card precisa de outro estado, não de um zero
- "Taxa de sucesso" pode ser 100% com 3 execuções, o que é ruído. Vale pensar em como mostrar confiança estatística baixa
- O gráfico de custo e o de execuções contam histórias diferentes e às vezes contraditórias (custo subiu, volume caiu, alguém trocou de modelo). Sobrepor ou separar é uma decisão de design relevante

#### Agentes

Lista filtrada por permissão. Colunas previstas: status, plataforma, dono, última execução, custo 30 dias, sparkline.

- Um agente pode estar em quatro status: `discovered`, `active`, `paused`, `archived`. `discovered` é especial e importante: é o agente que apareceu sozinho pela telemetria e **ainda não foi nomeado por ninguém**. A chave dele é algo como `sdr-inbound`, sem nome amigável. Existe um trabalho de design aqui: convidar o admin a nomear e categorizar, sem ser chato
- Plataforma é um enum: n8n, Leavo, HTTP, OpenAI Assistants, LangChain, CrewAI, custom, Paperclip. Vão precisar de identificação visual, e as marcas são de terceiros
- "Última execução" é o campo que denuncia o incidente mais caro e menos percebido: agente parado há dias sem ninguém notar

#### Detalhe do agente

Métricas, distribuição de latência, breakdown por modelo, erros recorrentes agrupados por assinatura, linha do tempo de execuções.

"Erros agrupados por assinatura" merece atenção: 400 execuções falhando pelo mesmo motivo devem virar **uma linha com contador**, nunca 400 linhas.

#### Detalhe da execução (run detail)

A tela mais densa e provavelmente a mais difícil. É para onde a pessoa vai quando algo deu errado.

- Linha do tempo dos passos (spans) em **waterfall**, como uma cascata de latência
- Cada passo tem: tipo (llm, tool, http, retrieval, agent, decision, human), nome, duração, status, e quando for LLM também provider, modelo, tokens de entrada, saída e cache, e custo
- Entrada e saída do payload, respeitando mascaramento
- Erro com stack quando houver

Desafios reais desta tela:

- A duração dos passos varia em ordens de grandeza. Um passo de 12ms ao lado de um de 40 segundos. Escala linear some com o pequeno, escala log mente sobre a proporção
- Um run pode ter 3 passos ou 200
- Pode haver aninhamento (`parent_span_id`), então é árvore, não lista
- Custo por passo é o que permite responder "que parte deste agente é cara"

#### Custos

Breakdown por agente, modelo, provider e período. Comparativo mês a mês. Export em CSV e PDF.

Aqui mora a maior armadilha de honestidade do produto, descrita na seção 9.

#### Alertas

Regras e histórico. Tipos de regra: taxa de erro, custo, latência, **silêncio** (agente sem executar há N horas) e budget. Canais: e-mail, WhatsApp, Slack, Teams, webhook.

#### Time

Membros, convites, papéis, e a concessão de acesso por agente. Só admin.

A tela de "quem vê qual agente" é uma matriz de permissão, e matriz de permissão é notoriamente difícil de desenhar bem. Existem três origens de acesso (direto, por time, por ownership) e a interface precisa deixar claro **por que** alguém tem acesso, senão o admin não consegue auditar.

#### Conexões

O wizard do catálogo, status, chaves, e o log dos últimos eventos recebidos.

Detalhe importante: o último passo do wizard fica **aguardando o primeiro evento chegar** e vira verde sozinho, com preview do payload recebido. É um momento de feedback ao vivo e é o que faz o cliente não abrir chamado. Vale carinho de design nesse instante específico.

Outro detalhe: a chave de ingestão é mostrada **uma única vez**, na criação. Nunca mais. A interface precisa comunicar isso com peso suficiente para a pessoa realmente copiar antes de fechar.

### Console StartU (cross-tenant)

Área separada, só para a equipe da StartU:

- Lista de clientes com saúde, volume, custo
- Provisionamento de cliente e do primeiro admin
- Catálogo de preços de modelos
- Fila de modelos sem preço e de eventos com erro de parsing
- Impersonation com banner e auditoria

Detalhe de segurança que vira detalhe de design: quem não é da StartU recebe **404** em toda rota do console, não 403. A existência do console não é revelada.

---

## 7. Os dados reais

Não invente formato. Isto é o que existe de verdade.

### O evento que o cliente envia

```json
{
  "event_id": "evt_9f2a...",
  "type": "run.finished",
  "ts": "2026-07-27T14:03:11.220Z",
  "agent": { "key": "sdr-inbound", "name": "SDR Inbound", "platform": "n8n" },
  "run": {
    "id": "exec_88213",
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
  "tags": ["producao", "campanha-julho"]
}
```

O bloco `business` é **livre**: cada cliente manda as chaves que fazem sentido no negócio dele. O design precisa lidar com isso: são pares chave-valor arbitrários, com valores string, número ou booleano. Não dá para desenhar um card fixo de "leads qualificados", porque o próximo cliente vai mandar "processos_triados" ou "tickets_resolvidos".

Este é provavelmente o problema de design mais interessante do produto: **como mostrar bem uma métrica que você não sabe qual é**.

### Status possíveis de uma execução

`running`, `success`, `error`, `timeout`, `cancelled`. Cinco estados, e `running` é transitório e pode ficar preso se o agente morrer sem reportar o fim.

### Canais

`whatsapp`, `teams`, `api`, `cron`, e o que mais o cliente mandar. É texto livre, então a UI precisa aguentar um valor desconhecido.

### O que o motor de preços devolve

```
costUsd:       "0.001446"  ou null
costBrl:       "0.007856"  ou null
fxRate:        "5.432100"  ou null
fxRateDate:    "2026-07-27"
fxSource:      'exact' | 'carried_forward' | 'missing'
pricingSource: 'event' | 'catalog' | 'unpriced'
```

Os `null` são reais e frequentes. Leia a seção 9.

### Métrica agregada por dia

Por cliente, agente e dia: execuções, sucessos, erros, tokens de entrada e saída, custo em USD e BRL, latência p50 e p95.

---

## 8. Referências: Paperclip, Langfuse e o que aprender de cada

### Paperclip

Paperclip é um **orquestrador** de agentes. A plataforma dispara os agentes por heartbeat, gerencia organograma, tickets, workspaces git, aprovações de plano, injeta credenciais e cobra pela execução que ela mesma disparou. São doze subsistemas; o que nos interessa são dois deles: Budget & Cost Control, e Activity & Events.

A decisão do projeto foi **não forkar o Paperclip**, porque o modelo mental é invertido: lá a plataforma executa o agente, aqui o agente roda na casa do cliente e apenas reporta. Metade da UI dele (tickets, organograma, workspaces, aprovações) seria desligada.

O que **copiamos dele como decisão de design comprovada**:

- Tudo escopado por cliente, em cada entidade, sem exceção
- Eventos de custo granulares por cliente, agente, projeto, provider e modelo
- Políticas de budget com limiar de aviso e parada dura
- Log de atividade imutável, com atribuição de ator em toda ação que muda estado
- Sistema de adaptadores e plugins, para não ter que forkar a cada nova integração

O que **não copiamos**, e o design não deve importar de lá:

- Metáfora de "agente como funcionário" com organograma. Aqui agente é entidade técnica observada, não pessoa
- Tickets e aprovação de plano
- Qualquer coisa que sugira que a plataforma executa o agente

Nota estratégica: no futuro o próprio Paperclip pode virar **mais um conector** que reporta para cá. Ou seja, ele não é concorrente, é fonte potencial. O mesmo vale para Langfuse.

### Langfuse

Ferramenta de observabilidade de LLM, open source, boa em tracing e em viewer de execução. Foi avaliada como base e descartada por um motivo específico e instrutivo: **exatamente os cinco recursos que este produto exige estão na versão paga**. RBAC em nível de projeto, log de auditoria, política de retenção, mascaramento de dado no servidor e customização de interface.

O que vale olhar nela: o viewer de trace em waterfall é maduro e resolve bem o problema de aninhamento e escala de duração. É a melhor referência disponível para a tela de detalhe da execução.

O que **não** copiar dela: o vocabulário. Ela fala em "trace", "session" e "project", que são palavras proibidas aqui, e o modelo mental dela é de desenvolvedor depurando código, não de gestor governando operação.

### Referências de categoria

Datadog, Grafana e New Relic resolvem observabilidade com densidade alta para operador técnico em tela grande. Vale estudar a disciplina de densidade e a linguagem de gráfico. Vale desconfiar do público: aqui a pessoa que mais precisa entender a tela pode ser a diretora de operações, não a pessoa de plantão.

---

## 9. As verdades desconfortáveis que a interface precisa contar

Esta é a seção mais importante do documento. Há uma regra explícita no projeto:

> Nada de mock silencioso. Se um dado não existe, a interface mostra estado vazio explícito, nunca número inventado para ficar bonito na tela.

Isso não é preciosismo. Este produto fala de dinheiro, e um número errado com aparência de certo destrói a confiança que sustenta o contrato de consultoria. Cada item abaixo é um caso real onde o caminho fácil seria mentir.

### 9.1 Modelo sem preço (`unpriced`)

Quando chega um modelo que não está no catálogo de preços, o custo é **nulo**, não zero. E mais: **uma única linha sem preço invalida o total da execução**, porque somar só o que dá produziria um número menor que o real.

O design precisa de uma representação para "custo desconhecido" que seja visualmente distinta de "custo zero" e de "custo baixo". E precisa funcionar dentro de uma tabela, dentro de um gráfico e dentro de um total agregado.

Este caso não é raro. Modelo novo sai toda semana.

### 9.2 Custo estimado no n8n

O n8n não expõe custo de token nativamente. Execução vinda de lá é marcada como `cost_estimated`. O número existe, mas é estimativa. Misturar estimativa com valor real num mesmo total sem sinalizar é enganoso.

### 9.3 Câmbio arrastado

Não existe cotação em fim de semana nem feriado. Quando não há taxa do dia, o sistema usa a última anterior e marca `carried_forward`, guardando a data efetivamente usada. Um valor em reais de um domingo foi convertido pela taxa de sexta. Isso é correto e é o que a PTAX permite, mas é informação que precisa estar disponível para quem for auditar a fatura.

### 9.4 "Pausar" não é o que a pessoa imagina

O sistema pode pausar um agente, mas com uma limitação honesta: **pausar significa que nenhuma execução nova começa, e não que a conversa que está no ar morre no meio**.

Existem três níveis de aplicação:

| Nível | Latência | Mata execução em curso |
| --- | --- | --- |
| Cooperativo (o agente consulta antes de rodar) | Próxima execução | Não |
| Nível de gatilho (desativamos o workflow na plataforma) | Segundos | Não |
| Nível de chamada (gateway de LLM, fase 2) | Imediata | Sim |

A v1 entrega os dois primeiros. Prometer parada instantânea seria criar expectativa que a arquitetura não sustenta. **A interface tem que ser honesta sobre isso no momento do clique**, não numa nota de rodapé.

### 9.5 Nem todo conector sabe pausar

Cada conector declara o que sabe fazer. A interface **só mostra o botão onde a capacidade existe**.

| Conector | telemetria | pausar | retomar |
| --- | --- | --- | --- |
| n8n com API key | sim | sim, desativa o workflow | sim |
| n8n só webhook | sim | cooperativo | cooperativo |
| Leavo.ai | sim | sim | sim |
| HTTP genérico / SDK | sim | cooperativo | cooperativo |

Consequência: duas linhas da mesma lista de agentes podem ter conjuntos de ação diferentes. Botão desabilitado com explicação, ou botão ausente, é decisão de design. Ausência silenciosa é ruim, porque o usuário fica procurando.

### 9.6 Budget não é instantâneo

O contador de gasto é incremental e atualiza a cada evento processado, mas a latência real fim a fim é de **segundos a poucos minutos**, dependendo da porta de ingestão. O painel não é tempo real de verdade. Isso precisa ficar explícito onde houver número de gasto contra limite.

### 9.7 Payload mascarado

Antes de persistir, dados pessoais são mascarados: CPF, CNPJ, telefone, e-mail, cartão. Cada cliente escolhe o modo: `none` (não guarda payload nenhum), `masked` ou `full`.

Ou seja, na tela de detalhe da execução, a entrada e a saída podem estar mascaradas ou simplesmente não existir. Os três casos precisam de tratamento visual, e o caso `none` não é erro, é configuração deliberada de privacidade.

### 9.8 Retenção

Payload tem TTL curto (30 a 90 dias, por cliente). Métrica agregada fica para sempre. Uma execução de seis meses atrás **tem número mas não tem conteúdo**. A tela de detalhe precisa saber lidar com isso sem parecer defeito.

---

## 10. Estados vazios: são o estado inicial, não a exceção

Todo cliente começa com zero de tudo. E, pela regra de permissão, um member pode continuar com zero para sempre. Estado vazio aqui não é caso de canto, é a primeira experiência.

Casos que precisam de tratamento próprio, cada um com uma ação diferente:

| Situação | O que o usuário precisa |
| --- | --- |
| Nenhuma conexão configurada | Ir para o wizard. É o único caminho |
| Conexão criada, nenhum evento ainda | Saber que estamos esperando, e que é normal demorar |
| Agentes existem, mas nenhum liberado para este member | Saber a quem pedir acesso |
| Agente existe, nenhuma execução no período filtrado | Perceber que é o filtro, não o agente |
| Agente sem executar há dias | Isso é um alerta disfarçado de vazio, não um estado neutro |
| Custo sem budget configurado | Convite a configurar, não um zero |

O último merece destaque: **"agente parado" é o incidente mais caro e o menos percebido** da operação. Um vazio silencioso ali é uma falha de produto.

---

## 11. O padrão de qualidade: piso do Impeccable

Esta seção reproduz o **craft floor** do plugin `pbakaus/impeccable`, lido direto do repositório, não resumido de segunda mão. São verificações sobre o resultado construído, não sobre intenção.

Uma ressalva sobre a fonte, porque ela importa: o `DESIGN.md` do Impeccable descreve o mundo visual **do site do próprio Impeccable** (folha de ouro sobre laca preta). Aquilo não se aplica aqui e não deve ser copiado. Este produto precisa ser neutro e preparado para white label. O que vale é o piso mecânico abaixo, que independe de paleta.

### Verificar no resultado

- **Contraste**: texto de corpo e placeholder acima de 4,5:1, texto grande acima de 3:1. Sobre superfície colorida, tinja o texto secundário a partir daquele matiz, **nunca cinza**
- **Profundidade**: sombra tem deslocamento e desfoque suave. Halo colorido com deslocamento zero é decoração, não profundidade
- **Espaçamento**: grupo apertado, separação generosa, mais espaço acima de um título do que abaixo. Leia os valores computados, não os pretendidos
- **Tipografia**: medida de corpo entre 65 e 75 caracteres, display no máximo 6rem, tracking não passa de -0,04em, títulos balanceados, degraus óbvios de escala e peso. Rode o texto real em todos os breakpoints e conserte o que estourar
- **Movimento**: um momento autoral, não efeito espalhado, e não a mesma entrada idêntica em cada seção. Ease-out exponencial a partir de um estado já visível
- **Estados**: hover, desabilitado, carregando, erro e vazio. Mais conteúdo real, controle funcionando, composição responsiva e foco por teclado
- **Texto**: a língua do próprio produto. Controle nomeia sua ação, erro nomeia o problema **e a recuperação**
- **Cobertura**: todo requisito do briefing presente e localizável em segundos

### Recusar

Estes são os defaults da categoria. Escolher um deles quando o eixo estava livre significa que não houve decisão.

**Estrutura de página**
- Grade de cartões do mesmo tamanho, com ícone mais título mais texto, como estrutura da página. Cartão é o contêiner preguiçoso, e cartão aninhado é sempre errado
- **O template de métrica em destaque**: número grande, rótulo pequeno, estatísticas de apoio, acento
- Kicker ou eyebrow acima de título. Este é banimento, não default: o título carrega o próprio peso
- Numeração de seção (01 / 02 / 03), a menos que a sequência em si informe algo
- Modal para tarefa que não precisa nem de interrupção nem de foco protegido

**Superfície**
- Texto com gradiente. Ênfase vem de peso ou tamanho
- Vidro e desfoque como decoração em vez de efeito específico
- `border-left` colorida acima de 1px em cartão, item de lista, callout ou alerta
- Sombra dura com deslocamento (`4px 4px 0`) fora de um mundo genuinamente neobrutalista
- **Sparkline, anel de progresso e retângulo arredondado com sombra suave fazendo as vezes de conteúdo**
- Monoespaçada como fantasia de "técnico", em vez de para código, dado ou medida
- Fonte de sistema (Arial Black, a sans da plataforma) como voz de display
- Glifo unicode ou emoji no lugar de sistema de ícone. Ícone é desenhado, de biblioteca real, com traço e peso consistentes
- Claro ou escuro escolhido por categoria. Escolha pela cena de uso: quem, onde, sob que luz ambiente

**Detalhes que reprovam com frequência**
- Declare elevação uma vez: borda **ou** sombra. Borda de 1px sob sombra larga e suave é o cartão fantasma
- Raio de cartão entre 12 e 16px. Pill é para controle pequeno
- Fundo é superfície. Listras de `repeating-linear-gradient` e grade em dois eixos precisam de uma tela, mapa ou planta de verdade por baixo
- Nunca anime uma imagem no hover. Ela não é alvo de ação; dê o retorno ao contêiner

### O conflito que isso cria com a nossa própria especificação

Vale encarar de frente, porque é real.

A especificação descreve o Overview como "cards de execuções, taxa de sucesso, custo do mês contra budget, custo por execução, agentes ativos". Isso é, literalmente, as duas coisas que o piso recusa: grade de cartões idênticos como estrutura da página, e o template de métrica em destaque. E o "sparkline" que a spec pede na lista de agentes está na lista de recusa como conteúdo decorativo.

Não estou pedindo para ignorar a especificação nem para ignorar o piso. Estou apontando que **o Overview é o problema de design mais interessante do projeto**: as cinco métricas precisam existir, mas a grade de caixas iguais é a solução que não decidiu nada. Uma proposta que resolva isso com hierarquia de verdade, em que a métrica que importa hoje domina e as outras se subordinam, vale mais que qualquer outra entrega deste briefing.

O mesmo vale para o sparkline: numa lista de agentes ele pode ser conteúdo legítimo, se responder uma pergunta que a pessoa tem. Vira decoração quando está lá porque lista de agentes costuma ter sparkline.

### Onde este produto é mais vulnerável

1. **Overview**, pelo motivo acima
2. **Cascata da execução**: é onde o contraste costuma quebrar, com rótulo cinza pequeno sobre barra colorida
3. **Gráfico**: é onde o acento vira decoração. Série de dado precisa de paleta categórica pensada para daltonismo, não da cor da marca repetida em opacidades diferentes
4. **Badge de status**: cinco estados de execução mais quatro de agente, e é aí que nasce proliferação de cor sem sistema
5. **Densidade de tabela**: é onde alvo de toque some no celular, e o alerta chega no celular

---

## 12. Restrições técnicas

O que já está decidido e não vale a pena redesenhar:

- **Next.js 15**, App Router, Server Components por padrão
- **shadcn/ui** como base de componente, com Radix por baixo. Estilo `new-york`, `baseColor: slate`, variáveis CSS ligadas
- **Tailwind v4**, tokens em OKLCH, tema claro e escuro
- **Recharts** para gráfico
- **tRPC** entre a interface e o servidor

Um endereço, três superfícies:

```
app.<marca>.com.br      portal do cliente
admin.<marca>.com.br    console StartU, mesma aplicação, rota protegida
ingest.<marca>.com.br   endpoint público de ingestão, sem interface
```

Autenticação é por **magic link**, sem senha. A tela de login tem um campo de e-mail e nada mais. Acesso sempre começa por convite de um admin, então não existe cadastro público nem tela de "criar conta".

Contexto de uso, para calibrar densidade: o portal é usado majoritariamente em desktop, por gestor de operação e por pessoa técnica. Mas o alerta chega no celular, e a pessoa vai querer abrir a execução que falhou pelo celular. **A tela de detalhe da execução precisa funcionar no telefone**, mesmo sendo a mais densa.

---

## 13. O que já existe construído

Para calibrar o que é desenho novo e o que é redesenho:

- Autenticação por magic link, retorno do convite e o banner de impersonation: existem, em versão funcional e feia
- Toda a camada de dados, permissão e isolamento entre clientes: pronta e testada
- A ingestão de eventos: pronta, com chave, assinatura e idempotência
- **Nenhuma tela de produto foi desenhada ainda.** Overview, Agentes, detalhe do agente, detalhe da execução, Custos, Alertas, Time e Conexões estão todos em branco

Ou seja: o design tem a folha limpa nas telas que importam, e um sistema de dados sólido embaixo.

---

## 14. Perguntas em aberto que o design pode ajudar a responder

Não são pedidos, são pontos onde uma boa proposta visual resolveria uma discussão que ainda está em aberto:

1. **Custo em duas moedas.** USD é o número real, BRL é o número que o cliente entende. Mostrar os dois sempre polui. Qual é a hierarquia certa, e onde a outra moeda aparece?

2. **O bloco `business` genérico.** Como mostrar bem uma métrica de negócio cujo nome e tipo você só descobre em tempo de execução? E como chegar em "R$ 4,68 por lead" a partir dela sem que o cliente precise configurar nada?

3. **Waterfall com escala extrema.** Passos de 12ms e de 40s no mesmo gráfico, com aninhamento e contagem variando de 3 a 200.

4. **A matriz de acesso por agente.** Três origens de permissão que precisam ser auditáveis, sem virar planilha.

5. **Representação de incerteza.** `unpriced`, `cost_estimated` e `carried_forward` são três tipos diferentes de "este número tem uma ressalva". Precisam de três tratamentos ou de um vocabulário visual comum?

6. **O agente `discovered`.** Ele aparece sozinho, sem nome e sem categoria. Como convidar o admin a batizá-lo sem transformar a lista numa lista de tarefas irritante?

7. **Honestidade sobre pausar.** Como comunicar, no momento do clique, que "pausar" significa "nenhuma execução nova começa" e não "para agora", sem encher a tela de aviso?

---

## 15. Resumo em uma página

- Produto: painel de observabilidade e custo de agentes de IA, multi-cliente, vendido junto de consultoria
- O sistema observa e governa, nunca executa
- Três níveis de acesso, e a mesma tela mostra coisas muito diferentes para cada um
- A marca não existe: tudo neutro e trocável, com white label previsto
- Português do Brasil, sem travessão e sem emoji
- Oito telas no portal, mais um console interno cross-cliente
- A tela mais difícil é o detalhe da execução, em waterfall
- A tela mais valiosa é a de custo ligado a resultado de negócio
- Estado vazio é a primeira experiência de todo cliente, não exceção
- Honestidade sobre número incerto é requisito de produto, não detalhe: custo desconhecido não é zero, estimativa não é medição, e pausar não é parar agora
- Antipadrões de interface gerada por IA estão catalogados na seção 11, com detector que roda em linha de comando
- Teste final de qualquer texto: troque o nome do produto pelo de um concorrente. Se nada ficar falso, reescreva
