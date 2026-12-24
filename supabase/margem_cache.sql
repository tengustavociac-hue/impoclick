-- Rodar manualmente no SQL Editor do Supabase, uma única vez.
--
-- Margem por produto (Amazon e Shopee) pré-calculada em segundo plano.
--
-- As duas telas hoje recalculam tudo do zero TODA VEZ que a aba é aberta —
-- sem nenhum cache entre uma visita e outra. Na Amazon isso já leva ~35s;
-- na Shopee, que faz uma chamada de escrow por pedido, pode levar bem mais
-- e precisar de várias rodadas automáticas (handleAmazonMargem/
-- handleShopeeMargem em api/ml-status.js, chamados em loop pelo front-end).
--
-- Um cron (ver handleMargemCron em api/ml-status.js, GitHub Actions a cada
-- 15 min) roda esse MESMO cálculo em segundo plano e guarda o resultado
-- pronto aqui, uma linha por usuário e por plataforma. A tela tenta ler esse
-- cache primeiro (action=margem-cache) e só cai no cálculo ao vivo de sempre
-- se ainda não existir nada pronto.
create table if not exists margem_cache (
  user_id       uuid not null references auth.users (id) on delete cascade,
  plataforma    text not null check (plataforma in ('amazon', 'shopee')),
  -- Último cálculo COMPLETO e bom, no mesmo formato que a tela já consome
  -- (ItemMargem[] da Amazon ou ItemMargemShopee[] da Shopee). Só é
  -- sobrescrito quando um ciclo termina inteiro.
  resumo        jsonb,
  resumo_em     timestamptz,
  -- 'calculando' = ciclo em andamento (continua no próximo tick); null =
  -- sem ciclo em andamento, só espera o resumo ficar velho pra recomeçar.
  fase          text,
  -- Estado intermediário do ciclo em andamento: somas brutas acumuladas e
  -- o token/cursor de onde a próxima rodada continua.
  progresso     jsonb,
  erro          text,
  atualizado_em timestamptz not null default now(),
  primary key (user_id, plataforma)
);

alter table margem_cache enable row level security;
drop policy if exists "own rows only" on margem_cache;
create policy "own rows only" on margem_cache
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

comment on table margem_cache is
  'Margem por produto (Amazon/Shopee) pré-calculada pelo cron (handleMargemCron em api/ml-status.js), pra abrir o painel já com número pronto em vez de recalcular do zero toda vez.';
