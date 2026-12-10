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

drop policy if exists "Allow backend wallet access" on public.monte_wallets;
create policy "Allow backend wallet access"
  on public.monte_wallets
  for all
  to anon, authenticated
  using (true)
  with check (true);

-- ProwlPay M-Pesa STK Push deposits ledger (with pass-through service fee tracking)
create table if not exists public.wallet_deposits (
  reference text primary key,
  user_id text not null,
  user_email text not null,
  phone text not null,
  wallet_amount numeric not null,
  service_fee numeric not null default 0,
  total_charged numeric not null,
  status text not null default 'pending'
    check (status in ('pending', 'completed', 'failed')),
  mpesa_receipt text,
  failure_reason text,
  note text default '',
  method_name text default 'M-Pesa',
  credited boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_wallet_deposits_user_id on public.wallet_deposits(user_id);
create index if not exists idx_wallet_deposits_user_email on public.wallet_deposits(user_email);

alter table public.wallet_deposits enable row level security;

drop policy if exists "Allow backend deposit access" on public.wallet_deposits;
create policy "Allow backend deposit access"
  on public.wallet_deposits
  for all
  to anon, authenticated
  using (true)
  with check (true);
