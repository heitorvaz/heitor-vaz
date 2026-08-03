# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Três níveis de identidade, e a diferença entre eles é estrutural, não cosmética.

**`tenant_admin`**: uma pessoa por empresa cliente, tipicamente quem contratou a consultoria. Vê todos os agentes da conta, custo consolidado, convida membros, cria conexões e define budgets. É quem abre o painel na segunda-feira para saber quanto a operação custou na semana. O limite de um admin por conta é configurável (`max_admins`, default 1), não estrutural.

**`tenant_member`**: pessoa da operação do cliente. Vê **apenas** os agentes aos quais tem acesso explícito, resolvido pela união de três origens: acesso direto, acesso via time, ou ser o dono do agente. Consequência que atravessa todo o produto: a mesma tela mostra conteúdo radicalmente diferente para pessoas diferentes, e um member pode legitimamente ver zero agentes.

**`tenant_viewer`**: igual ao member, somente leitura, e pode ter o custo escondido se o admin configurar.

**`startu_staff`**: equipe da StartU, cross-tenant. Tem um console separado e pode assumir a identidade de um cliente para dar suporte, sempre com registro em auditoria.

O contexto de uso do member e do admin é desktop na maior parte do tempo. Mas o alerta chega no celular, e a pessoa vai querer abrir dali a execução que falhou de madrugada.

## Product Purpose

Plano de controle multi-tenant de observabilidade e FinOps para agentes de IA, entregue como SaaS pela StartU (consultoria de tecnologia e marketing) junto do contrato de consultoria.

Hoje a StartU entrega agentes espalhados em vários runtimes (n8n, Leavo.ai, código próprio, plataformas de terceiros) e o cliente não tem visibilidade unificada de quatro coisas: quais agentes existem, quanto cada um está rodando, quanto cada um está custando, e o que aconteceu dentro da execução que falhou.

Sucesso, na definição do próprio projeto: um cliente real abre o painel, vê seus agentes com o custo correto do mês, e abre a execução que falhou ontem. Se isso funciona, o produto existe.

## Positioning

**O sistema não executa agentes.** Eles rodam na infraestrutura do cliente e reportam telemetria para cá. O sistema consolida, precifica, audita, alerta e pode pausar. Qualquer proposta que envolva executar o agente do cliente dentro da plataforma está errada por definição.

O mecanismo que um concorrente não copia de graça é o bloco `business`: junto de cada execução, o cliente manda métricas de negócio dele, com chaves que só ele define. Isso liga custo a resultado e produz a frase que renova contrato:

> "Este agente custou R$ 412 no mês e gerou 88 leads qualificados. R$ 4,68 por lead."

Ferramenta genérica de observabilidade de LLM não entrega isso, porque não sabe o que é um lead qualificado no negócio daquele cliente. A consultoria sabe, porque configurou o agente.

Corolário para o produto: custo sozinho é commodity. Custo ao lado de resultado de negócio é o produto.

## Operating Context

O cliente conecta uma origem e os agentes **aparecem sozinhos**. Não existe cadastro prévio, nem editor de fluxo, nem botão de criar agente. Um agente que chega pela telemetria sem ser conhecido nasce em status `discovered`, sem nome amigável, esperando que o admin o batize.

Cinco portas de entrada de telemetria, das quais duas estão na v1:

1. Webhook genérico, um POST HTTP assinado. É a porta natural do n8n
2. Pull por API, em que um worker consome a API da plataforma do cliente sem que ele altere nada nos fluxos dele. É assim que um cliente legado é plugado em vinte minutos
3. Gateway de LLM, fase 2
4. OTLP / OpenTelemetry, fase 2
5. SDKs próprios, fase 2

O onboarding é por catálogo declarativo: cada conector é um manifesto versionado, e a interface renderiza o passo a passo a partir dele, sem código específico por plataforma. O último passo fica aguardando o primeiro evento chegar e vira verde sozinho, com preview do payload recebido.

Autenticação é por magic link, sem senha. Acesso sempre começa por convite de um admin, então não existe cadastro público.

## Capabilities and Constraints

### Vocabulário fechado

Estes termos são usados sem sinônimo, inclusive no texto da interface:

**tenant** (a empresa cliente, unidade de isolamento), **membership** (vínculo de pessoa com conta), **connection** (uma origem de dados configurada), **agent** (a entidade observada), **run** (uma execução), **span** (um passo dentro da execução), **connector** (o manifesto que ensina o sistema a falar com uma plataforma), **control action** (comando enviado de volta à plataforma de origem).

Proibidos, porque pertencem a outros produtos: "company", "project", "workspace", "trace", "session".

### Stack confirmada

Next.js 15 App Router, shadcn/ui sobre Radix, Tailwind v4 com tokens em OKLCH e tema claro e escuro, Recharts para gráfico, tRPC entre interface e servidor. Postgres via Supabase, Redis para fila, Cloudflare R2 para payload.

Três endereços, um deployment: portal do cliente, console da StartU (mesma aplicação, rota protegida) e o endpoint público de ingestão, que não tem interface.

### Limites que o produto assume e a interface precisa contar

Estes não são bugs a esconder. São propriedades do sistema, e omitir qualquer um deles produz um número que parece certo e não é.

- **Modelo sem preço**: quando chega um modelo fora do catálogo, o custo é **nulo, não zero**. E uma única linha sem preço invalida o total da execução, porque somar só o que dá produziria um número menor que o real. Modelo novo sai toda semana, então isto é frequente
- **Custo estimado**: o n8n não expõe custo de token nativamente. Execução vinda de lá é estimativa, não medição
- **Câmbio arrastado**: não há cotação em fim de semana nem feriado. Sem taxa do dia, o sistema usa a última anterior e guarda qual foi. A taxa fica congelada no registro, então histórico nunca muda retroativamente
- **Pausar não é parar agora**: pausar significa que nenhuma execução nova começa, e não que a conversa que está no ar morre no meio. Parada imediata só existe com o gateway de LLM, que é fase 2. Prometer o contrário cria expectativa que a arquitetura não sustenta
- **Nem todo conector sabe pausar**: cada conector declara suas capacidades, e a ação só existe onde a capacidade existe. Duas linhas da mesma lista podem ter conjuntos de ação diferentes
- **Budget não é tempo real**: o contador é incremental, mas a latência fim a fim é de segundos a poucos minutos
- **Payload pode não existir**: dado pessoal é mascarado antes de persistir (CPF, CNPJ, telefone, e-mail, cartão), e cada cliente escolhe entre `none`, `masked` e `full`. No modo `none` não há payload nenhum, por configuração deliberada de privacidade
- **Retenção**: payload tem TTL de 30 a 90 dias por cliente; métrica agregada fica para sempre. Uma execução de seis meses atrás tem número mas não tem conteúdo

### Formatos de dado

Status de execução: `running`, `success`, `error`, `timeout`, `cancelled`. `running` é transitório e pode ficar preso se o agente morrer sem reportar o fim.

Status de agente: `discovered`, `active`, `paused`, `archived`.

Tipos de passo: `llm`, `tool`, `http`, `retrieval`, `agent`, `decision`, `human`. Passos podem ser aninhados, então é árvore e não lista.

Plataformas: n8n, Leavo, HTTP, OpenAI Assistants, LangChain, CrewAI, custom, Paperclip.

Canal é texto livre (`whatsapp`, `teams`, `api`, `cron`, e o que mais o cliente mandar).

O bloco `business` é de esquema aberto: pares chave-valor arbitrários, com valor string, número ou booleano. Cada cliente manda o que faz sentido no negócio dele.

### Decisões de produto ainda em aberto

- O nome comercial não foi definido
- Se o produto é entregue dentro do contrato de consultoria ou cobrado à parte, o que muda a necessidade de faturamento
- Se haverá markup sobre o consumo de tokens revendido ao cliente
- Qual cliente piloto define quais conectores entram primeiro

## Brand Commitments

**A marca não existe ainda.** O nome comercial não foi definido. `cockpit` é apenas identificador técnico interno e nunca aparece na tela.

Consequências que são vinculantes, não preferências:

- Nenhuma string de marca escrita direto em componente. Todo nome visível vem de variável de ambiente
- Nenhuma paleta pode assumir uma cor de marca
- White label por cliente está previsto na fase 3: o mesmo app com a identidade do cliente. Cor primária e logotipo serão variáveis

Voz e escrita, já fechadas:

- Português do Brasil em toda a interface
- **Sem travessão (em dash)** em nenhum texto visível
- **Sem emoji** em nenhum texto visível
- Números em formato brasileiro (`R$ 1.234,56`), datas convertidas para America/Sao_Paulo na apresentação
- Tom direto, técnico sem ser hostil, honesto sobre limitação. O público é gestor de operação e pessoa técnica de empresa média, não desenvolvedor de plataforma

## Evidence on Hand

**Existe e é real:**

- O esquema do evento canônico, com exemplo de payload de produção documentado em `docs/ARCHITECTURE.md` seção 3.1
- A camada de dados completa: tenancy, permissão, isolamento entre clientes, ingestão assinada, todos com teste de integração contra Postgres
- Autenticação por magic link, retorno de convite e banner de impersonation, em versão funcional sem tratamento visual
- Custo de infraestrutura estimado na fase inicial: US$ 80 a 150 por mês, crescendo com volume de eventos e não com número de clientes

**Não existe e não pode ser inventado:**

- Nenhuma tela de produto foi desenhada. Overview, Agentes, detalhe do agente, detalhe da execução, Custos, Alertas, Time e Conexões estão em branco
- Nenhum cliente em produção ainda, portanto nenhum depoimento, logotipo de cliente, número de adoção ou estudo de caso
- Nenhum benchmark de desempenho comparativo com concorrente
- A frase "R$ 4,68 por lead" é ilustrativa do mecanismo, não um resultado medido de um cliente real

## Product Principles

1. **Observar e governar, nunca executar.** A interface não é onde o agente nasce ou roda. É onde ele é visto, precificado e, se preciso, pausado.

2. **Número incerto se declara.** Custo desconhecido não é zero, estimativa não é medição, e taxa arrastada não é taxa do dia. Este produto fala do dinheiro do cliente, e um número errado com aparência de certo destrói a confiança que sustenta o contrato de consultoria.

3. **Estado vazio é a primeira experiência, não a exceção.** Todo cliente começa com zero de tudo, e um member pode continuar com zero para sempre. Cada vazio tem uma causa diferente e exige uma ação diferente.

4. **Custo só vale ao lado de resultado.** Sempre que houver espaço para mostrar quanto custou, pergunte se dá para mostrar o que aquilo produziu.

5. **A promessa cabe no que a arquitetura sustenta.** Quando a capacidade tem limite, o limite aparece no momento da ação, não numa nota de rodapé.

## Accessibility & Inclusion

Requisito específico do produto: o alerta chega no celular e leva a pessoa para a tela mais densa do sistema, o detalhe da execução em cascata. Essa tela precisa funcionar no telefone, incluindo alvo de toque adequado.

Segundo requisito: séries de dado em gráfico precisam de paleta categórica legível para daltonismo, porque distinguir agente por cor é o mecanismo central das telas de custo e de volume.

Terceiro: uma cor de acento que passa contraste em título grande frequentemente reprova em rótulo pequeno. Como a cor primária será variável por cliente no white label, o sistema precisa prever a variante de acento para texto pequeno desde o começo, senão a acessibilidade quebra exatamente onde o dado importa.
