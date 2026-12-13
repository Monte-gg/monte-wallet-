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
revoke all on table public.monte_wallets from anon, authenticated;
grant all on table public.monte_wallets to service_role;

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
  payout_eligible boolean not null default false,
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

alter table public.wallet_deposits
  add column if not exists payout_eligible boolean not null default false;

alter table public.wallet_deposits enable row level security;

drop policy if exists "Allow backend deposit access" on public.wallet_deposits;
revoke all on table public.wallet_deposits from anon, authenticated;
grant all on table public.wallet_deposits to service_role;

-- Server-only ledger operations. Apply this schema update before enabling any
-- live money movement.
create or replace function public.monte_wallet_credit_deposit(
  p_email text,
  p_reference text,
  p_transaction jsonb,
  p_mpesa_receipt text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id text;
  v_wallet jsonb;
  v_transactions jsonb;
  v_existing jsonb;
  v_deposit public.wallet_deposits%rowtype;
  v_transaction jsonb;
  v_amount numeric;
  v_balance numeric;
  v_verified_deposits numeric;
  v_reserved_withdrawals numeric;
  v_reserved_budgets numeric;
  v_reserved_savings numeric;
  v_cashable_balance numeric;
  v_net_transfers numeric := 0;
  v_version bigint;
begin
  if coalesce(trim(p_reference), '') = ''
     or jsonb_typeof(p_transaction) is distinct from 'object'
     or p_transaction->>'type' is distinct from 'deposit'
     or coalesce(trim(p_transaction->>'id'), '') = '' then
    return jsonb_build_object('ok', false, 'error', 'invalid_deposit_credit');
  end if;

  select id, coalesce(wallet, '{}'::jsonb)
    into v_user_id, v_wallet
    from public.monte_wallets
   where email = lower(trim(p_email))
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  select *
    into v_deposit
    from public.wallet_deposits
   where reference = p_reference
     and user_email = lower(trim(p_email))
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'deposit_not_found');
  end if;
  if v_deposit.user_id is distinct from v_user_id then
    return jsonb_build_object('ok', false, 'error', 'deposit_account_mismatch');
  end if;

  v_transactions := case
    when jsonb_typeof(v_wallet->'transactions') = 'array' then v_wallet->'transactions'
    else '[]'::jsonb
  end;
  v_version := case
    when coalesce(v_wallet->>'_serverVersion', '') ~ '^[0-9]+$'
      then (v_wallet->>'_serverVersion')::bigint
    else 0
  end;
  select item
    into v_existing
    from jsonb_array_elements(v_transactions) as transactions(item)
   where item->>'prowlpayReference' = p_reference
   limit 1;

  if v_deposit.credited or v_existing is not null then
    update public.wallet_deposits
       set status = 'completed',
           credited = true,
           mpesa_receipt = coalesce(nullif(p_mpesa_receipt, ''), mpesa_receipt),
           updated_at = clock_timestamp()
     where reference = p_reference
     returning * into v_deposit;
    return jsonb_build_object(
      'ok', true,
      'alreadyCredited', true,
      'wallet', v_wallet,
      'transaction', v_existing,
      'deposit', to_jsonb(v_deposit)
    );
  end if;

  if v_deposit.status not in ('pending', 'completed') then
    return jsonb_build_object('ok', false, 'error', 'deposit_not_payable');
  end if;

  v_amount := v_deposit.wallet_amount;
  if coalesce((p_transaction->>'amount')::numeric, -1) is distinct from v_amount
     or coalesce((p_transaction->>'totalCharged')::numeric, -1) is distinct from v_deposit.total_charged then
    return jsonb_build_object('ok', false, 'error', 'invalid_deposit_amount');
  end if;

  v_transaction := p_transaction || jsonb_build_object(
    'prowlpayReference', p_reference,
    'status', 'Completed'
  );
  v_balance := case
    when coalesce(v_wallet->>'balance', '') ~ '^[0-9]+([.][0-9]+)?$'
      then (v_wallet->>'balance')::numeric
    else 0
  end;
  select coalesce(sum(wallet_amount), 0)
    into v_verified_deposits
    from public.wallet_deposits
   where user_id = v_user_id
     and credited = true
     and payout_eligible = true
     and status = 'completed';
  select coalesce(sum(case
      when item->>'type' = 'transfer' and item->>'direction' = 'out' then -coalesce(nullif(item->>'amount', '')::numeric, 0)
      when item->>'type' = 'receive' and item->>'category' = 'Transfer' then coalesce(nullif(item->>'amount', '')::numeric, 0)
      else 0 end), 0)
    into v_net_transfers
    from jsonb_array_elements(v_transactions) as transactions(item);
  select coalesce(sum(
      case
        when coalesce(item->>'totalCharged', '') ~ '^[0-9]+([.][0-9]+)?$'
          then (item->>'totalCharged')::numeric
        else 0
      end
    ), 0)
    into v_reserved_withdrawals
    from jsonb_array_elements(v_transactions) as transactions(item)
   where item->>'type' = 'withdrawal'
     and item->>'payoutProvider' = 'prowlpay'
     and upper(coalesce(item->>'status', '')) in ('PROCESSING', 'COMPLETED');
  v_reserved_budgets := case
    when coalesce(v_wallet->>'billsBudget', '') ~ '^[0-9]+([.][0-9]+)?$'
      then greatest((v_wallet->>'billsBudget')::numeric, 0)
    else 0
  end;
  select coalesce(sum(
      case
        when coalesce(goal->>'saved', '') ~ '^[0-9]+([.][0-9]+)?$'
          then greatest((goal->>'saved')::numeric, 0)
        else 0
      end
    ), 0)
    into v_reserved_savings
    from jsonb_array_elements(
      case
        when jsonb_typeof(v_wallet->'goals') = 'array' then v_wallet->'goals'
        else '[]'::jsonb
      end
    ) as goals(goal);
  v_cashable_balance := greatest(
    0,
    v_verified_deposits + v_net_transfers + v_amount - v_reserved_withdrawals
      - v_reserved_budgets - v_reserved_savings
  );
  v_wallet := jsonb_set(
    jsonb_set(
      v_wallet,
      '{balance}',
      to_jsonb(least(round(v_balance + v_amount, 2), v_cashable_balance)),
      true
    ),
    '{transactions}',
    jsonb_build_array(v_transaction) || (
      select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb)
        from (
          select item, ordinal
            from jsonb_array_elements(v_transactions) with ordinality as entries(item, ordinal)
           where ordinal <= 119
              or item->>'payoutProvider' = 'prowlpay'
              or coalesce(item->>'prowlpayReference', '') <> ''
        ) recent
    ),
    true
  );
  v_wallet := jsonb_set(v_wallet, '{_serverVersion}', to_jsonb(v_version + 1), true);

  update public.monte_wallets
     set wallet = v_wallet,
         updated_at = clock_timestamp()
   where email = lower(trim(p_email));
  update public.wallet_deposits
     set status = 'completed',
         credited = true,
         payout_eligible = true,
         mpesa_receipt = coalesce(nullif(p_mpesa_receipt, ''), mpesa_receipt),
         updated_at = clock_timestamp()
   where reference = p_reference
   returning * into v_deposit;

  return jsonb_build_object(
    'ok', true,
    'alreadyCredited', false,
    'wallet', v_wallet,
    'transaction', v_transaction,
    'deposit', to_jsonb(v_deposit)
  );
end;
$$;

create or replace function public.monte_wallet_reserve_withdrawal(
  p_email text,
  p_total numeric,
  p_transaction jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id text;
  v_wallet jsonb;
  v_balance numeric;
  v_transactions jsonb;
  v_kept_transactions jsonb;
  v_existing jsonb;
  v_existing_amount numeric;
  v_transaction jsonb;
  v_verified_deposits numeric;
  v_reserved_withdrawals numeric;
  v_reserved_budgets numeric;
  v_reserved_savings numeric;
  v_cashable_balance numeric;
  v_net_transfers numeric := 0;
  v_version bigint;
begin
  if p_total is null
     or p_total <= 0
     or jsonb_typeof(p_transaction) is distinct from 'object'
     or coalesce(trim(p_transaction->>'id'), '') = ''
     or coalesce(trim(p_transaction->>'reference'), '') = ''
     or coalesce((p_transaction->>'totalCharged')::numeric, -1) is distinct from p_total then
    return jsonb_build_object('ok', false, 'error', 'invalid_withdrawal');
  end if;

  select id, coalesce(wallet, '{}'::jsonb)
    into v_user_id, v_wallet
    from public.monte_wallets
   where email = lower(trim(p_email))
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  v_transactions := case
    when jsonb_typeof(v_wallet->'transactions') = 'array' then v_wallet->'transactions'
    else '[]'::jsonb
  end;
  v_version := case
    when coalesce(v_wallet->>'_serverVersion', '') ~ '^[0-9]+$'
      then (v_wallet->>'_serverVersion')::bigint
    else 0
  end;

  select item
    into v_existing
    from jsonb_array_elements(v_transactions) as transactions(item)
   where item->>'reference' = p_transaction->>'reference'
     and item->>'type' = 'withdrawal'
   limit 1;

  if v_existing is not null then
    v_existing_amount := case
      when coalesce(v_existing->>'amount', '') ~ '^[0-9]+([.][0-9]+)?$'
        then (v_existing->>'amount')::numeric
      else -1
    end;

    if v_existing_amount is distinct from (p_transaction->>'amount')::numeric
       or coalesce(v_existing->>'phone', '') is distinct from coalesce(p_transaction->>'phone', '') then
      return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
    end if;
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'wallet', v_wallet,
      'transaction', v_existing
    );
  end if;

  v_balance := case
    when coalesce(v_wallet->>'balance', '') ~ '^[0-9]+([.][0-9]+)?$'
      then (v_wallet->>'balance')::numeric
    else 0
  end;
  select coalesce(sum(wallet_amount), 0)
    into v_verified_deposits
    from public.wallet_deposits
   where user_id = v_user_id
     and credited = true
     and payout_eligible = true
     and status = 'completed';
  select coalesce(sum(case
      when item->>'type' = 'transfer' and item->>'direction' = 'out' then -coalesce(nullif(item->>'amount', '')::numeric, 0)
      when item->>'type' = 'receive' and item->>'category' = 'Transfer' then coalesce(nullif(item->>'amount', '')::numeric, 0)
      else 0 end), 0)
    into v_net_transfers
    from jsonb_array_elements(v_transactions) as transactions(item);

  select coalesce(sum(
      case
        when coalesce(item->>'totalCharged', '') ~ '^[0-9]+([.][0-9]+)?$'
          then (item->>'totalCharged')::numeric
        else 0
      end
    ), 0)
    into v_reserved_withdrawals
    from jsonb_array_elements(v_transactions) as transactions(item)
   where item->>'type' = 'withdrawal'
     and item->>'payoutProvider' = 'prowlpay'
     and upper(coalesce(item->>'status', '')) in ('PROCESSING', 'COMPLETED');

  v_reserved_budgets := case
    when coalesce(v_wallet->>'billsBudget', '') ~ '^[0-9]+([.][0-9]+)?$'
      then greatest((v_wallet->>'billsBudget')::numeric, 0)
    else 0
  end;
  select coalesce(sum(
      case
        when coalesce(goal->>'saved', '') ~ '^[0-9]+([.][0-9]+)?$'
          then greatest((goal->>'saved')::numeric, 0)
        else 0
      end
    ), 0)
    into v_reserved_savings
    from jsonb_array_elements(
      case
        when jsonb_typeof(v_wallet->'goals') = 'array' then v_wallet->'goals'
        else '[]'::jsonb
      end
    ) as goals(goal);

  v_cashable_balance := greatest(
    0,
    v_verified_deposits + v_net_transfers - v_reserved_withdrawals - v_reserved_budgets - v_reserved_savings
  );
  if v_balance < p_total then
    return jsonb_build_object(
      'ok', false,
      'error', 'insufficient_balance',
      'balance', v_balance
    );
  end if;
  if v_cashable_balance < p_total then
    return jsonb_build_object(
      'ok', false,
      'error', 'insufficient_verified_balance',
      'balance', v_balance,
      'cashableBalance', v_cashable_balance
    );
  end if;

  select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb)
    into v_kept_transactions
    from (
      select item, ordinal
        from jsonb_array_elements(v_transactions) with ordinality as entries(item, ordinal)
       where ordinal <= 119
          or item->>'payoutProvider' = 'prowlpay'
          or coalesce(item->>'prowlpayReference', '') <> ''
    ) recent;

  v_transaction := p_transaction || jsonb_build_object('status', 'Processing');
  v_transactions := jsonb_build_array(v_transaction) || v_kept_transactions;
  v_wallet := jsonb_set(
    jsonb_set(
      v_wallet,
      '{balance}',
      to_jsonb(least(round(v_balance - p_total, 2), greatest(v_cashable_balance - p_total, 0))),
      true
    ),
    '{transactions}',
    v_transactions,
    true
  );
  v_wallet := jsonb_set(v_wallet, '{_serverVersion}', to_jsonb(v_version + 1), true);

  update public.monte_wallets
     set wallet = v_wallet,
         updated_at = clock_timestamp()
   where email = lower(trim(p_email));

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'wallet', v_wallet,
    'transaction', v_transaction
  );
end;
$$;

create or replace function public.monte_wallet_update_withdrawal(
  p_email text,
  p_transaction_id text,
  p_status text,
  p_patch jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_wallet jsonb;
  v_balance numeric;
  v_transactions jsonb;
  v_new_transactions jsonb := '[]'::jsonb;
  v_item jsonb;
  v_updated_item jsonb;
  v_refund numeric := 0;
  v_found boolean := false;
  v_status text := upper(trim(p_status));
  v_version bigint;
begin
  if v_status not in ('PROCESSING', 'COMPLETED', 'FAILED') then
    return jsonb_build_object('ok', false, 'error', 'invalid_withdrawal_status');
  end if;

  select coalesce(wallet, '{}'::jsonb)
    into v_wallet
    from public.monte_wallets
   where email = lower(trim(p_email))
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  v_transactions := case
    when jsonb_typeof(v_wallet->'transactions') = 'array' then v_wallet->'transactions'
    else '[]'::jsonb
  end;
  v_version := case
    when coalesce(v_wallet->>'_serverVersion', '') ~ '^[0-9]+$'
      then (v_wallet->>'_serverVersion')::bigint
    else 0
  end;

  for v_item in select value from jsonb_array_elements(v_transactions) as entries(value)
  loop
    if v_item->>'id' = p_transaction_id and v_item->>'type' = 'withdrawal' then
      v_found := true;
      if upper(coalesce(v_item->>'status', '')) in ('COMPLETED', 'FAILED') then
        return jsonb_build_object(
          'ok', true,
          'alreadyFinalized', true,
          'wallet', v_wallet,
          'transaction', v_item
        );
      end if;

      v_updated_item := v_item || coalesce(p_patch, '{}'::jsonb) ||
        jsonb_build_object('status', initcap(v_status), 'updatedAt', clock_timestamp());
      if v_status = 'FAILED' then
        v_refund := coalesce(nullif(v_item->>'totalCharged', '')::numeric, 0);
        v_updated_item := v_updated_item || jsonb_build_object(
          'refundedAt', clock_timestamp(),
          'failureReason', coalesce(p_patch->>'failureReason', 'ProwlPay rejected the transfer.')
        );
      end if;
      v_new_transactions := v_new_transactions || jsonb_build_array(v_updated_item);
    else
      v_new_transactions := v_new_transactions || jsonb_build_array(v_item);
    end if;
  end loop;

  if not v_found then
    return jsonb_build_object('ok', false, 'error', 'withdrawal_not_found');
  end if;

  v_balance := coalesce(nullif(v_wallet->>'balance', '')::numeric, 0) + v_refund;
  v_wallet := jsonb_set(
    jsonb_set(v_wallet, '{balance}', to_jsonb(round(v_balance, 2)), true),
    '{transactions}',
    v_new_transactions,
    true
  );
  v_wallet := jsonb_set(v_wallet, '{_serverVersion}', to_jsonb(v_version + 1), true);

  update public.monte_wallets
     set wallet = v_wallet,
         updated_at = clock_timestamp()
   where email = lower(trim(p_email));

  return jsonb_build_object(
    'ok', true,
    'wallet', v_wallet,
    'transaction', (
      select item
        from jsonb_array_elements(v_new_transactions) as transactions(item)
       where item->>'id' = p_transaction_id
       limit 1
    )
  );
end;
$$;

create or replace function public.monte_wallet_sync_user(
  p_current_email text,
  p_email text,
  p_id text,
  p_full_name text,
  p_pin_hash text,
  p_wallet jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_row public.monte_wallets%rowtype;
  v_wallet jsonb := coalesce(p_wallet, '{}'::jsonb);
  v_old_wallet jsonb;
  v_transactions jsonb;
  v_client_transactions jsonb;
  v_server_transactions jsonb;
  v_verified_deposits numeric;
  v_reserved_withdrawals numeric;
  v_reserved_budgets numeric;
  v_reserved_savings numeric;
  v_cashable_balance numeric;
  v_net_transfers numeric := 0;
  v_requested_balance numeric;
  v_current_version bigint;
  v_requested_version bigint;
begin
  select *
    into v_row
    from public.monte_wallets
   where email = lower(trim(p_current_email))
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  v_old_wallet := coalesce(v_row.wallet, '{}'::jsonb);
  v_current_version := case
    when coalesce(v_old_wallet->>'_serverVersion', '') ~ '^[0-9]+$'
      then (v_old_wallet->>'_serverVersion')::bigint
    else 0
  end;
  v_requested_version := case
    when coalesce(v_wallet->>'_serverVersion', '') ~ '^[0-9]+$'
      then (v_wallet->>'_serverVersion')::bigint
    else 0
  end;
  if v_requested_version <> v_current_version then
    return jsonb_build_object(
      'ok', false,
      'error', 'sync_conflict',
      'user', to_jsonb(v_row)
    );
  end if;
  v_transactions := case
    when jsonb_typeof(v_old_wallet->'transactions') = 'array'
      then v_old_wallet->'transactions'
    else '[]'::jsonb
  end;

  select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb)
    into v_server_transactions
    from jsonb_array_elements(v_transactions) with ordinality as entries(item, ordinal)
   where item->>'payoutProvider' = 'prowlpay'
      or coalesce(item->>'prowlpayReference', '') <> '';

  select coalesce(jsonb_agg(item order by ordinal), '[]'::jsonb)
    into v_client_transactions
    from jsonb_array_elements(
      case
        when jsonb_typeof(v_wallet->'transactions') = 'array' then v_wallet->'transactions'
        else '[]'::jsonb
      end
    ) with ordinality as entries(item, ordinal)
   where coalesce(item->>'payoutProvider', '') <> 'prowlpay'
     and coalesce(item->>'prowlpayReference', '') = '';

  select coalesce(sum(wallet_amount), 0)
    into v_verified_deposits
    from public.wallet_deposits
   where user_id = v_row.id
     and credited = true
     and payout_eligible = true
     and status = 'completed';
  select coalesce(sum(case
      when item->>'type' = 'transfer' and item->>'direction' = 'out' then -coalesce(nullif(item->>'amount', '')::numeric, 0)
      when item->>'type' = 'receive' and item->>'category' = 'Transfer' then coalesce(nullif(item->>'amount', '')::numeric, 0)
      else 0 end), 0)
    into v_net_transfers
    from jsonb_array_elements(v_transactions) as transactions(item);

  select coalesce(sum(
      case
        when coalesce(item->>'totalCharged', '') ~ '^[0-9]+([.][0-9]+)?$'
          then (item->>'totalCharged')::numeric
        else 0
      end
    ), 0)
    into v_reserved_withdrawals
    from jsonb_array_elements(v_transactions) as transactions(item)
   where item->>'type' = 'withdrawal'
     and item->>'payoutProvider' = 'prowlpay'
     and upper(coalesce(item->>'status', '')) in ('PROCESSING', 'COMPLETED');

  v_reserved_budgets := case
    when coalesce(v_wallet->>'billsBudget', '') ~ '^[0-9]+([.][0-9]+)?$'
      then greatest((v_wallet->>'billsBudget')::numeric, 0)
    else 0
  end;
  select coalesce(sum(
      case
        when coalesce(goal->>'saved', '') ~ '^[0-9]+([.][0-9]+)?$'
          then greatest((goal->>'saved')::numeric, 0)
        else 0
      end
    ), 0)
    into v_reserved_savings
    from jsonb_array_elements(
      case
        when jsonb_typeof(v_wallet->'goals') = 'array' then v_wallet->'goals'
        else '[]'::jsonb
      end
    ) as goals(goal);

  v_cashable_balance := greatest(
    0,
    v_verified_deposits + v_net_transfers - v_reserved_withdrawals - v_reserved_budgets - v_reserved_savings
  );
  v_requested_balance := case
    when coalesce(v_wallet->>'balance', '') ~ '^[0-9]+([.][0-9]+)?$'
      then greatest((v_wallet->>'balance')::numeric, 0)
    else 0
  end;

  v_wallet := jsonb_set(
    jsonb_set(
      v_wallet,
      '{balance}',
      to_jsonb(least(v_requested_balance, v_cashable_balance)),
      true
    ),
    '{transactions}',
    v_server_transactions || v_client_transactions,
    true
  );
  v_wallet := jsonb_set(
    v_wallet,
    '{_serverVersion}',
    to_jsonb(v_current_version + 1),
    true
  );

  update public.monte_wallets
     set email = lower(trim(p_email)),
         id = p_id,
         full_name = p_full_name,
         pin_hash = p_pin_hash,
         wallet = v_wallet,
         updated_at = clock_timestamp()
   where email = lower(trim(p_current_email))
   returning * into v_row;

  update public.wallet_deposits
     set user_email = lower(trim(p_email))
   where user_id = v_row.id
     and user_email <> lower(trim(p_email));

  if to_regclass('public.monte_chamas') is not null then
    execute
      'update public.monte_chamas set owner_email = $1, updated_at = clock_timestamp() where lower(owner_email) = $2 and owner_email <> $1'
      using lower(trim(p_email)), lower(trim(p_current_email));
  end if;

  return jsonb_build_object('ok', true, 'user', to_jsonb(v_row));
end;
$$;

create or replace function public.monte_wallet_delete_user(p_email text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id text;
  v_wallet jsonb;
begin
  select id, coalesce(wallet, '{}'::jsonb)
    into v_user_id, v_wallet
    from public.monte_wallets
   where email = lower(trim(p_email))
   for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  if exists (
    select 1
      from jsonb_array_elements(
        case
          when jsonb_typeof(v_wallet->'transactions') = 'array' then v_wallet->'transactions'
          else '[]'::jsonb
        end
      ) as transactions(item)
     where item->>'type' = 'withdrawal'
       and item->>'payoutProvider' = 'prowlpay'
       and upper(coalesce(item->>'status', '')) = 'PROCESSING'
  ) then
    return jsonb_build_object('ok', false, 'error', 'pending_withdrawal');
  end if;
  if exists (
    select 1
      from public.wallet_deposits
     where user_id = v_user_id
       and status = 'pending'
  ) then
    return jsonb_build_object('ok', false, 'error', 'pending_deposit');
  end if;

  delete from public.monte_wallets
   where email = lower(trim(p_email));
  return jsonb_build_object('ok', true, 'deleted', true);
end;
$$;

revoke all on function public.monte_wallet_credit_deposit(text, text, jsonb, text)
  from public, anon, authenticated;
revoke all on function public.monte_wallet_reserve_withdrawal(text, numeric, jsonb)
  from public, anon, authenticated;
revoke all on function public.monte_wallet_update_withdrawal(text, text, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.monte_wallet_sync_user(text, text, text, text, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.monte_wallet_delete_user(text)
  from public, anon, authenticated;
grant execute on function public.monte_wallet_credit_deposit(text, text, jsonb, text)
  to service_role;
grant execute on function public.monte_wallet_reserve_withdrawal(text, numeric, jsonb)
  to service_role;
grant execute on function public.monte_wallet_update_withdrawal(text, text, text, jsonb)
  to service_role;
grant execute on function public.monte_wallet_sync_user(text, text, text, text, text, jsonb)
  to service_role;
grant execute on function public.monte_wallet_delete_user(text)
  to service_role;

create or replace function public.monte_wallet_transfer(
  p_sender_email text,
  p_recipient_email text,
  p_amount numeric,
  p_sender_transaction jsonb,
  p_recipient_transaction jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_sender public.monte_wallets%rowtype;
  v_recipient public.monte_wallets%rowtype;
  v_sender_wallet jsonb;
  v_recipient_wallet jsonb;
  v_sender_balance numeric;
  v_recipient_balance numeric;
  v_sender_version bigint;
  v_recipient_version bigint;
  v_existing jsonb;
begin
  if coalesce(trim(p_sender_email), '') = '' or coalesce(trim(p_recipient_email), '') = ''
     or lower(trim(p_sender_email)) = lower(trim(p_recipient_email))
     or p_amount is null or p_amount < 10 or p_amount <> trunc(p_amount)
     or jsonb_typeof(p_sender_transaction) <> 'object'
     or jsonb_typeof(p_recipient_transaction) <> 'object' then
    return jsonb_build_object('ok', false, 'error', 'invalid_transfer');
  end if;

  perform 1 from public.monte_wallets
   where email in (lower(trim(p_sender_email)), lower(trim(p_recipient_email)))
   order by email for update;
  select * into v_sender from public.monte_wallets where email = lower(trim(p_sender_email));
  select * into v_recipient from public.monte_wallets where email = lower(trim(p_recipient_email));
  if v_sender.id is null or v_recipient.id is null then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;

  v_sender_wallet := coalesce(v_sender.wallet, '{}'::jsonb);
  v_recipient_wallet := coalesce(v_recipient.wallet, '{}'::jsonb);
  select item into v_existing
    from jsonb_array_elements(coalesce(v_sender_wallet->'transactions', '[]'::jsonb)) as entries(item)
   where item->>'type' = 'transfer' and item->>'reference' = p_sender_transaction->>'reference'
   limit 1;
  if v_existing is not null then
    if v_existing->>'recipientEmail' <> lower(trim(p_recipient_email))
       or coalesce(v_existing->>'amount', '') <> coalesce(p_sender_transaction->>'amount', '') then
      return jsonb_build_object('ok', false, 'error', 'idempotency_conflict');
    end if;
    return jsonb_build_object('ok', true, 'sender', to_jsonb(v_sender), 'recipient', to_jsonb(v_recipient));
  end if;
  v_sender_balance := greatest(coalesce(nullif(v_sender_wallet->>'balance', '')::numeric, 0), 0);
  if v_sender_balance < p_amount then
    return jsonb_build_object('ok', false, 'error', 'insufficient_balance');
  end if;
  v_recipient_balance := greatest(coalesce(nullif(v_recipient_wallet->>'balance', '')::numeric, 0), 0);
  v_sender_version := coalesce(nullif(v_sender_wallet->>'_serverVersion', '')::bigint, 0);
  v_recipient_version := coalesce(nullif(v_recipient_wallet->>'_serverVersion', '')::bigint, 0);
  v_sender_wallet := jsonb_set(v_sender_wallet, '{balance}', to_jsonb(round(v_sender_balance - p_amount, 2)), true);
  v_sender_wallet := jsonb_set(v_sender_wallet, '{transactions}', jsonb_build_array(p_sender_transaction) || coalesce(v_sender_wallet->'transactions', '[]'::jsonb), true);
  v_sender_wallet := jsonb_set(v_sender_wallet, '{_serverVersion}', to_jsonb(v_sender_version + 1), true);
  v_recipient_wallet := jsonb_set(v_recipient_wallet, '{balance}', to_jsonb(round(v_recipient_balance + p_amount, 2)), true);
  v_recipient_wallet := jsonb_set(v_recipient_wallet, '{transactions}', jsonb_build_array(p_recipient_transaction) || coalesce(v_recipient_wallet->'transactions', '[]'::jsonb), true);
  v_recipient_wallet := jsonb_set(v_recipient_wallet, '{_serverVersion}', to_jsonb(v_recipient_version + 1), true);
  update public.monte_wallets set wallet = v_sender_wallet, updated_at = clock_timestamp()
   where email = lower(trim(p_sender_email)) returning * into v_sender;
  update public.monte_wallets set wallet = v_recipient_wallet, updated_at = clock_timestamp()
   where email = lower(trim(p_recipient_email)) returning * into v_recipient;
  return jsonb_build_object('ok', true, 'sender', to_jsonb(v_sender), 'recipient', to_jsonb(v_recipient));
end;
$$;

revoke all on function public.monte_wallet_transfer(text, text, numeric, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.monte_wallet_transfer(text, text, numeric, jsonb, jsonb)
  to service_role;


-- Chama & Groups: rotating savings circles with ProwlPay STK Push contributions
-- and B2C pot payouts. Managed exclusively by the backend service role.
create table if not exists public.monte_chamas (
  id text primary key,
  owner_email text not null,
  name text not null,
  contribution_amount numeric not null,
  frequency text not null default 'monthly'
    check (frequency in ('weekly', 'monthly', 'one_time')),
  auto_payout boolean not null default false,
  current_round integer not null default 1,
  current_turn_index integer not null default 0,
  pot_balance numeric not null default 0,
  members jsonb not null default '[]'::jsonb,
  history jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_monte_chamas_owner on public.monte_chamas(owner_email);

alter table public.monte_chamas enable row level security;

drop policy if exists "Allow backend chama access" on public.monte_chamas;
revoke all on table public.monte_chamas from anon, authenticated;
grant all on table public.monte_chamas to service_role;
