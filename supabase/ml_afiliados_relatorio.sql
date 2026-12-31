-- Rodar manualmente no SQL Editor do Supabase, uma única vez.
--
-- Custo do programa de Afiliados do Mercado Livre, por anúncio — não existe
-- API pública pra isso (só o painel vendedores.mercadolivre.com.br/seller-
-- affiliates), então o usuário importa o relatório de campanhas (.xlsx) pelo
-- painel; o custo vem diluído entre TODAS as vendas do anúncio no período
-- (afiliado + não afiliado), igual já funciona com o Ads da Amazon/Shopee —
-- ver ml-painel.js. por_dia guarda um balde por dia (AAAA-MM-DD) pra poder
-- recortar qualquer período de 7 a 90 dias sem reimportar o relatório,
-- mesma técnica usada pro Ads da Shopee (ver api/ml-status.js).
create table if not exists ml_afiliados_relatorio (
    user_id uuid not null references auth.users (id) on delete cascade,
    item_id text not null,
    custo_total numeric not null default 0,
    unidades_afiliado bigint not null default 0,
    pedidos_afiliado bigint not null default 0,
    por_dia jsonb not null default '{}'::jsonb,
    periodo_inicio date not null,
    periodo_fim date not null,
    atualizado_em timestamptz not null default now(),
    primary key (user_id, item_id)
);

alter table ml_afiliados_relatorio enable row level security;
drop policy if exists "own rows only" on ml_afiliados_relatorio;
create policy "own rows only" on ml_afiliados_relatorio
    for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
