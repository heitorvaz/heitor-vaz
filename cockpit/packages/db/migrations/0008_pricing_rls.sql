-- RLS e privilegios das tabelas de precificacao e do rollup diario.
--
-- ATENCAO ao formato dos GRANT daqui: tabela a tabela, nunca
-- `GRANT ... ON ALL TABLES IN SCHEMA public`. As migrations 0002 e 0004 usam a forma
-- coletiva, e ela era inofensiva porque nao havia tabela particionada no schema. Depois
-- da 0007 existe: a forma coletiva alcancaria `runs_2026_07`, `spans_default` e cada
-- particao futura, e quem tem SELECT direto na particao le a particao sem passar pelo
-- privilegio nem pela policy da mae (secao 7 do PARTITIONING.md).

-- `agent_metrics_daily` tem tenant_id, entao segue a regra 2 do CLAUDE.md sem excecao.
ALTER TABLE agent_metrics_daily ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE agent_metrics_daily FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

GRANT SELECT ON agent_metrics_daily TO authenticated;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON agent_metrics_daily TO service_role;
--> statement-breakpoint

-- Metrica e por agente, entao a leitura repete a uniao de visibilidade de `runs`: o
-- filtro por tenant nao basta, o member so enxerga agente ao qual tem acesso.
CREATE POLICY agent_metrics_daily_read ON agent_metrics_daily FOR SELECT
  USING (
    (tenant_id IN (SELECT app.tenant_ids()) AND agent_id IN (SELECT app.visible_agent_ids()))
    OR app.is_startu_staff()
  );
--> statement-breakpoint

-- Quem escreve rollup e o worker, que entra por service_role. O portal nunca escreve
-- metrica: numero na tela vem sempre de dado processado, nunca de acao de usuario.
CREATE POLICY agent_metrics_daily_service_write ON agent_metrics_daily FOR ALL
  TO service_role USING (true) WITH CHECK (true);
--> statement-breakpoint

-- `model_pricing` e `fx_rates` sao a unica excecao da regra 2 do CLAUDE.md, e a razao e
-- que nao ha o que isolar: sao catalogos GLOBAIS, sem `tenant_id`. Preco de tabela de um
-- provedor e cotacao PTAX do dia sao fato de mercado, identicos para todos os tenants, e
-- mantidos pela StartU no console cross-tenant (ARCHITECTURE.md secao 6). Nao existe
-- coluna por onde filtrar, e inventar um `tenant_id` para satisfazer a regra so
-- duplicaria a mesma linha por cliente.
--
-- O que continua valendo e a metade de escrita da regra: RLS fica ativa, a leitura e
-- liberada para qualquer sessao autenticada, e a escrita e so do papel de servico e do
-- staff da StartU. Cliente enxerga o preco que o custo dele usou e nao consegue mexer
-- nele, que e o que sustenta a regra 8 do CLAUDE.md.
ALTER TABLE model_pricing ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE fx_rates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE model_pricing FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE fx_rates FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- O staff da StartU edita catalogo pela sessao normal do console, que e `authenticated`,
-- entao o privilegio de escrita precisa existir para o papel e quem separa staff de
-- cliente e a policy abaixo.
GRANT SELECT, INSERT, UPDATE, DELETE ON model_pricing, fx_rates TO authenticated;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON model_pricing, fx_rates TO service_role;
--> statement-breakpoint

CREATE POLICY model_pricing_read ON model_pricing FOR SELECT
  TO authenticated USING (true);
--> statement-breakpoint
CREATE POLICY model_pricing_staff_write ON model_pricing FOR ALL
  USING (app.is_startu_staff())
  WITH CHECK (app.is_startu_staff());
--> statement-breakpoint

CREATE POLICY fx_rates_read ON fx_rates FOR SELECT
  TO authenticated USING (true);
--> statement-breakpoint
CREATE POLICY fx_rates_staff_write ON fx_rates FOR ALL
  USING (app.is_startu_staff())
  WITH CHECK (app.is_startu_staff());
