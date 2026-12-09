-- Monte Wallet Supabase Schema
-- Paste and run once in Supabase Dashboard -> SQL Editor
-- Project: https://zffoozoifgmgplukzxzd.supabase.co

create table if not exists public.monte_wallets (
  email text primary key,
  id text not null,
  full_name text not null,
  pin_hash text not null,
  wallet jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_monte_wallets_id on public.monte_wallets(id);

alter table public.monte_wallets enable row level security;

-- Allows the backend to read/write when using the publishable key.
-- For stricter production security, add SUPABASE_SERVICE_ROLE_KEY (or sb_secret_...)
-- on Render and drop this policy.
drop policy if exists "Allow backend wallet access" on public.monte_wallets;
create policy "Allow backend wallet access"
  on public.monte_wallets
  for all
  to anon, authenticated
  using (true)
  with check (true);
