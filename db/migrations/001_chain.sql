create schema if not exists chain;

create or replace function chain.reject_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'append-only table: %.%', tg_table_schema, tg_table_name;
end;
$$;

create table if not exists chain.blocks (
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
  inserted_at timestamptz not null default now()
);

create table if not exists chain.transactions (
  tx_id bytea primary key check (octet_length(tx_id) = 32),
  block_height bigint not null references chain.blocks(height),
  tx_index integer not null check (tx_index >= 0),
  version smallint not null check (version = 1),
  chain_id text not null,
  tx_type text not null check (tx_type in ('genesis', 'transfer')),
  input_count integer not null check (input_count >= 0),
  output_count integer not null check (output_count >= 1),
  raw_tx bytea not null check (octet_length(raw_tx) > 0),
  inserted_at timestamptz not null default now(),
  unique (block_height, tx_index),
  check (
    (tx_type = 'genesis' and input_count = 0)
    or (tx_type = 'transfer' and input_count > 0)
  )
);

create table if not exists chain.tx_inputs (
  tx_id bytea not null references chain.transactions(tx_id),
  input_index integer not null check (input_index >= 0),
  prev_tx_id bytea not null check (octet_length(prev_tx_id) = 32),
  prev_output_index integer not null check (prev_output_index >= 0),
  pubkey bytea not null check (octet_length(pubkey) = 32),
  signature bytea not null check (octet_length(signature) = 64),
  inserted_at timestamptz not null default now(),
  primary key (tx_id, input_index)
);

create table if not exists chain.tx_outputs (
  tx_id bytea not null references chain.transactions(tx_id),
  output_index integer not null check (output_index >= 0),
  amount bigint not null check (amount > 0),
  owner_pubkey_hash bytea not null check (octet_length(owner_pubkey_hash) = 32),
  lock_type smallint not null default 1 check (lock_type = 1),
  inserted_at timestamptz not null default now(),
  primary key (tx_id, output_index)
);

create index if not exists chain_transactions_block_height_tx_index_idx
  on chain.transactions (block_height, tx_index);

create index if not exists chain_tx_inputs_prev_out_idx
  on chain.tx_inputs (prev_tx_id, prev_output_index);

create index if not exists chain_tx_outputs_owner_idx
  on chain.tx_outputs (owner_pubkey_hash);

drop trigger if exists chain_blocks_no_mutation on chain.blocks;
create trigger chain_blocks_no_mutation
before update or delete on chain.blocks
for each row execute function chain.reject_mutation();

drop trigger if exists chain_transactions_no_mutation on chain.transactions;
create trigger chain_transactions_no_mutation
before update or delete on chain.transactions
for each row execute function chain.reject_mutation();

drop trigger if exists chain_tx_inputs_no_mutation on chain.tx_inputs;
create trigger chain_tx_inputs_no_mutation
before update or delete on chain.tx_inputs
for each row execute function chain.reject_mutation();

drop trigger if exists chain_tx_outputs_no_mutation on chain.tx_outputs;
create trigger chain_tx_outputs_no_mutation
before update or delete on chain.tx_outputs
for each row execute function chain.reject_mutation();
