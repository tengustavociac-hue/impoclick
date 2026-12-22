-- Rodar manualmente no SQL Editor do Supabase, uma única vez.
--
-- Tabela unificada de custo por SKU, pedida pelo usuário pra não precisar
-- cadastrar o mesmo custo em Amazon, Shopee e Mercado Livre separadamente
-- (hoje cada painel guarda o custo em ml_item_costs, com uma chave diferente
-- por plataforma: MLB no Mercado Livre, SKU com prefixo "amz:" na Amazon,
-- ID interno do item na Shopee). Esta tabela é NOVA e totalmente à parte —
-- não migra nem apaga nada de ml_item_costs, e nenhum painel lê dela ainda.
-- É só a base da tela "Custos de produto" (Precificação), que coleta o SKU
-- de cada plataforma e deixa cadastrar o custo uma vez por SKU.
create table if not exists product_cost_by_sku (
  user_id    uuid not null references auth.users (id) on delete cascade,
  sku        text not null,
  unit_cost  numeric not null check (unit_cost >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, sku)
);

alter table product_cost_by_sku enable row level security;
drop policy if exists "own rows only" on product_cost_by_sku;
create policy "own rows only" on product_cost_by_sku
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

comment on table product_cost_by_sku is
  'Custo unitário por SKU, compartilhado entre Amazon/Shopee/Mercado Livre. SKU já normalizado (maiúsculo, sem o sufixo "-FBA" que a Amazon usa pra itens enviados ao Full).';
