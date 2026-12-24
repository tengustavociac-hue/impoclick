-- Rodar manualmente no SQL Editor do Supabase, uma única vez.
--
-- Resumo de 90 dias do Mercado Livre, pré-calculado em segundo plano.
--
-- A tela síncrona (api/ml-market.js, action=resumo) tem dois tetos que uma
-- conta de bom volume estoura dentro dos 60s de uma requisição: só lê um
-- número máximo de páginas de pedidos, e só calcula preço/comissão/frete dos
-- anúncios que mais venderam por receita — o resto some do "líquido total".
-- Pro período de 90 dias, esses dois tetos somem: um cron (ver
-- handleResumoCron, chamado a cada 15 min pelo GitHub Actions, mesmo padrão
-- do ml-reviews.js) lê TODOS os pedidos e calcula o preço/comissão/frete de
-- TODOS os anúncios que venderam, aos poucos — um pedaço por tick, porque
-- isso também não cabe num único request de 60s — e guarda o resultado
-- pronto aqui. A tela só lê essa tabela quando o período é 90 dias.
create table if not exists ml_resumo_cache (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  -- Último resumo COMPLETO e bom (o formato é o mesmo que a tela síncrona
  -- devolve). Só é sobrescrito quando um ciclo termina inteiro — um erro no
  -- meio do ciclo não apaga o último resumo que funcionou.
  resumo        jsonb,
  resumo_em     timestamptz,
  -- 'itens' = tem um ciclo em andamento (continua no próximo tick); null =
  -- sem ciclo em andamento, só espera o resumo ficar velho pra recomeçar.
  fase          text,
  -- Estado intermediário do ciclo em andamento: pedidos já lidos, lista de
  -- anúncios ainda por enriquecer, e por onde a próxima rodada continua.
  progresso     jsonb,
  erro          text,
  atualizado_em timestamptz not null default now()
);

alter table ml_resumo_cache enable row level security;
drop policy if exists "own rows only" on ml_resumo_cache;
create policy "own rows only" on ml_resumo_cache
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

comment on table ml_resumo_cache is
  'Resumo de 90 dias do Mercado Livre pré-calculado pelo cron (handleResumoCron em api/ml-market.js), sem os tetos de página/anúncio da tela síncrona.';
