create schema if not exists ops;

create table if not exists ops.mempool_transactions (
  tx_id bytea primary key check (octet_length(tx_id) = 32),
  chain_id text not null,
  raw_tx bytea not null,
  status text not null check (status in ('pending', 'selected', 'rejected', 'expired')),
  reject_code text,
  reject_detail text,
  selected_block_height bigint,
  received_at timestamptz not null default now(),
  last_checked_at timestamptz,
  check (
    (status = 'selected' and selected_block_height is not null)
    or (status <> 'selected')
  ),
  check (
    (status = 'rejected' and reject_code is not null)
    or (status <> 'rejected')
  )
);

create index if not exists ops_mempool_status_received_idx
  on ops.mempool_transactions (status, received_at);

create table if not exists ops.rejected_transactions (
  id bigint generated always as identity primary key,
  tx_id bytea,
  chain_id text not null,
  raw_tx bytea not null,
  reject_code text not null,
  reject_detail text,
  received_at timestamptz not null default now()
);

create table if not exists ops.publication_checkpoint (
  checkpoint_name text primary key,
  last_published_height bigint not null default -1,
  last_published_block_hash bytea,
  updated_at timestamptz not null default now(),
  check (
    (last_published_height = -1 and last_published_block_hash is null)
    or (last_published_height >= 0 and octet_length(last_published_block_hash) = 32)
  )
);

insert into ops.publication_checkpoint (checkpoint_name)
values ('main')
on conflict (checkpoint_name) do nothing;
