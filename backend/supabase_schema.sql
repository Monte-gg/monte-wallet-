-- Optional Supabase table for persistent Monte Wallet cloud storage
-- Run in Supabase Dashboard -> SQL Editor if you configure SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY

create table if not exists public.monte_wallets (
  email text primary key,
  id text not null,
  full_name text not null,
  pin_hash text not null,
  wallet jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.monte_wallets enable row level security;
