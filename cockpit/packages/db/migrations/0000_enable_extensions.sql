-- Extensoes de infraestrutura. Nenhuma tabela de dominio nesta migration.
--
-- pgcrypto entrega gen_random_uuid(), usada como default de chave primaria a partir
-- do PR 3. citext deixa e-mail e slug comparaveis sem diferenca de caixa, o que evita
-- convite duplicado e colisao de slug de tenant.
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS "citext";
