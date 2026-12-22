-- Rodar manualmente no SQL Editor do Supabase, uma única vez.
--
-- Coluna pra guardar o token da API v2 do Tiny (ERP), usado só pra
-- pré-preencher o custo na tela "Custos de produto" (não substitui a coleta
-- de SKU de Amazon/Shopee/Mercado Livre — o Tiny só ajuda a preencher o
-- custo mais rápido pra SKU que já apareceu em algum marketplace).
-- O Tiny v2 usa um token fixo por conta (sem OAuth), colado direto pelo
-- usuário na tela.
alter table profiles add column if not exists tiny_api_token text;
