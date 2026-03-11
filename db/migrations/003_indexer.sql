create schema if not exists indexer;

create or replace function indexer.reject_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'append-only table: %.%', tg_table_schema, tg_table_name;
end;
$$;

create table if not exists indexer.sync_checkpoint (
  checkpoint_name text primary key,
  last_verified_height bigint not null default -1,
  last_verified_block_hash bytea,
  updated_at timestamptz not null default now(),
  check (
    (last_verified_height = -1 and last_verified_block_hash is null)
    or (last_verified_height >= 0 and octet_length(last_verified_block_hash) = 32)
  )
);

insert into indexer.sync_checkpoint (checkpoint_name)
values ('main')
on conflict (checkpoint_name) do nothing;

create table if not exists indexer.utxo_set (
  tx_id bytea not null check (octet_length(tx_id) = 32),
  output_index integer not null check (output_index >= 0),
  amount bigint not null check (amount > 0),
  owner_pubkey_hash bytea not null check (octet_length(owner_pubkey_hash) = 32),
  created_in_block_height bigint not null check (created_in_block_height >= 0),
  primary key (tx_id, output_index)
);

create index if not exists indexer_utxo_owner_idx
  on indexer.utxo_set (owner_pubkey_hash);

create table if not exists indexer.balances (
  owner_pubkey_hash bytea primary key check (octet_length(owner_pubkey_hash) = 32),
  balance bigint not null check (balance >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists indexer.verified_blocks (
  height bigint primary key check (height >= 0),
  block_hash bytea not null unique check (octet_length(block_hash) = 32),
  tx_count integer not null check (tx_count >= 1),
  verified_at timestamptz not null default now()
);

create table if not exists indexer.replay_alerts (
  id bigint generated always as identity primary key,
  block_height bigint,
  block_hash bytea,
  reason_code text not null,
  detail jsonb,
  detected_at timestamptz not null default now(),
  check (block_hash is null or octet_length(block_hash) = 32)
);

create table if not exists indexer.blocks (
  height bigint primary key check (height >= 0),
  version smallint not null check (version = 1),
  chain_id text not null,
  block_hash bytea not null unique check (octet_length(block_hash) = 32),
  prev_block_hash bytea not null check (octet_length(prev_block_hash) = 32),
  body_hash bytea not null check (octet_length(body_hash) = 32),
  sequencer_pubkey bytea not null check (octet_length(sequencer_pubkey) = 32),
  sequencer_signature bytea not null check (octet_length(sequencer_signature) = 64),
  tx_count integer not null check (tx_count >= 1),
  timestamp_ms bigint not null check (timestamp_ms >= 0),
  verified_at timestamptz not null default now()
);

create table if not exists indexer.transactions (
  tx_id bytea primary key check (octet_length(tx_id) = 32),
  block_height bigint not null references indexer.blocks(height),
  tx_index integer not null check (tx_index >= 0),
  version smallint not null check (version = 1),
  chain_id text not null,
  tx_type text not null check (tx_type in ('genesis', 'transfer')),
  input_count integer not null check (input_count >= 0),
  output_count integer not null check (output_count >= 1),
  raw_tx bytea not null check (octet_length(raw_tx) > 0),
  verified_at timestamptz not null default now(),
  unique (block_height, tx_index)
);

create table if not exists indexer.tx_inputs (
  tx_id bytea not null references indexer.transactions(tx_id),
  input_index integer not null check (input_index >= 0),
  prev_tx_id bytea not null check (octet_length(prev_tx_id) = 32),
  prev_output_index integer not null check (prev_output_index >= 0),
  pubkey bytea not null check (octet_length(pubkey) = 32),
  signature bytea not null check (octet_length(signature) = 64),
  verified_at timestamptz not null default now(),
  primary key (tx_id, input_index)
);

create table if not exists indexer.tx_outputs (
  tx_id bytea not null references indexer.transactions(tx_id),
  output_index integer not null check (output_index >= 0),
  amount bigint not null check (amount > 0),
  owner_pubkey_hash bytea not null check (octet_length(owner_pubkey_hash) = 32),
  lock_type smallint not null default 1 check (lock_type = 1),
  verified_at timestamptz not null default now(),
  primary key (tx_id, output_index)
);

create index if not exists indexer_transactions_block_height_tx_index_idx
  on indexer.transactions (block_height, tx_index);

create index if not exists indexer_tx_inputs_prev_out_idx
  on indexer.tx_inputs (prev_tx_id, prev_output_index);

create index if not exists indexer_tx_outputs_owner_idx
  on indexer.tx_outputs (owner_pubkey_hash);

drop trigger if exists indexer_blocks_no_mutation on indexer.blocks;
create trigger indexer_blocks_no_mutation
before update or delete on indexer.blocks
for each row execute function indexer.reject_mutation();

drop trigger if exists indexer_transactions_no_mutation on indexer.transactions;
create trigger indexer_transactions_no_mutation
before update or delete on indexer.transactions
for each row execute function indexer.reject_mutation();

drop trigger if exists indexer_tx_inputs_no_mutation on indexer.tx_inputs;
create trigger indexer_tx_inputs_no_mutation
before update or delete on indexer.tx_inputs
for each row execute function indexer.reject_mutation();

drop trigger if exists indexer_tx_outputs_no_mutation on indexer.tx_outputs;
create trigger indexer_tx_outputs_no_mutation
before update or delete on indexer.tx_outputs
for each row execute function indexer.reject_mutation();
