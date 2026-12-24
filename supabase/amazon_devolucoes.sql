-- Estado dos relatórios de devolução da Amazon (assíncronos: pede, espera a
-- Amazon gerar, baixa). Uma coluna só, com um objeto por tipo de relatório:
--
--   { "fba": { "reportId": "...", "status": "DONE", "pedidoEm": "...",
--              "geradoEm": "...", "itens": [ ... ] },
--     "mfn": { ... } }
--
-- JSONB em vez de seis colunas (uma por campo, vezes dois canais) porque o
-- formato é do fluxo de relatório, não do negócio: se a Amazon mudar o
-- relatório, muda o conteúdo e não o esquema. Mesmo raciocínio do
-- amazon_catalog_items, que já guarda a lista inteira num campo só.
--
-- Rodar no SQL Editor do Supabase.

alter table public.profiles
    add column if not exists amazon_returns_reports jsonb;

comment on column public.profiles.amazon_returns_reports is
    'Estado e conteúdo dos relatórios de devolução da Amazon, por canal (fba/mfn). Preenchido por api/ml-status.js?provider=amazon&action=devolucoes-relatorio.';

-- Sem policy nova: profiles já tem RLS de "só as próprias linhas", e o
-- handler escreve com a service role, que não passa por RLS.
