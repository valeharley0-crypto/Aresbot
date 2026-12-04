-- À exécuter une fois dans Supabase → SQL Editor
create table if not exists public.scalp_state (
  user_id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.scalp_state enable row level security;

-- Nécessaire seulement si SUPABASE_KEY est une clé « publishable » (une clé « secret » contourne RLS et n'en a pas besoin)
drop policy if exists scalp_state_all on public.scalp_state;
create policy scalp_state_all on public.scalp_state for all to anon using (true) with check (true);
