-- Rodar manualmente no SQL Editor do Supabase, uma única vez.
--
-- Colunas pra acompanhar o relatório assíncrono de catálogo da Amazon
-- (Reports API, GET_MERCHANT_LISTINGS_ALL_DATA), usado pela tela "Custos de
-- produto" pra listar TODO o catálogo ativo da Amazon — não só os SKUs que
-- venderam nos últimos 30 dias (que enviesava pra produto FBA). O relatório
-- pode levar horas pra ficar pronto na primeira vez, então o estado precisa
-- ficar salvo aqui (não só em memória), pra não pedir um relatório novo toda
-- vez que o usuário reabre a tela.
alter table profiles add column if not exists amazon_catalog_report_id text;
alter table profiles add column if not exists amazon_catalog_report_status text;
alter table profiles add column if not exists amazon_catalog_report_requested_at timestamptz;
alter table profiles add column if not exists amazon_catalog_items jsonb;
