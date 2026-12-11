-- Perfis de configuracao (CFG) do Dockia sincronizados por conta.
--
-- Rode uma vez no SQL Editor do projeto Supabase do Checklist PR (o mesmo do login do
-- Dockia). Uma linha por pessoa com a lista inteira de perfis da aba Contas
-- ({ auto, list, updatedAt }); a RLS deixa cada conta ler e gravar so a propria linha.

create table if not exists public.dockia_profiles (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.dockia_profiles enable row level security;

drop policy if exists "dockia_profiles_select_own" on public.dockia_profiles;
create policy "dockia_profiles_select_own" on public.dockia_profiles
  for select using (auth.uid() = user_id);

drop policy if exists "dockia_profiles_insert_own" on public.dockia_profiles;
create policy "dockia_profiles_insert_own" on public.dockia_profiles
  for insert with check (auth.uid() = user_id);

drop policy if exists "dockia_profiles_update_own" on public.dockia_profiles;
create policy "dockia_profiles_update_own" on public.dockia_profiles
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "dockia_profiles_delete_own" on public.dockia_profiles;
create policy "dockia_profiles_delete_own" on public.dockia_profiles
  for delete using (auth.uid() = user_id);

grant select, insert, update, delete on public.dockia_profiles to authenticated;
