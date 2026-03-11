create table if not exists indexer.assets (
  asset_id bytea primary key check (octet_length(asset_id) = 32),
  created_in_tx_id bytea not null unique check (octet_length(created_in_tx_id) = 32),
  created_in_block_height bigint not null check (created_in_block_height >= 0),
  verified_at timestamptz not null default now()
);

create table if not exists indexer.asset_supplies (
  asset_id bytea primary key check (octet_length(asset_id) = 32),
  circulating_supply bigint not null check (circulating_supply >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists indexer.asset_balances (
  owner_pubkey_hash bytea not null check (octet_length(owner_pubkey_hash) = 32),
  asset_id bytea not null check (octet_length(asset_id) = 32),
  balance bigint not null check (balance >= 0),
  updated_at timestamptz not null default now(),
  primary key (owner_pubkey_hash, asset_id)
);

create index if not exists indexer_asset_balances_asset_idx
  on indexer.asset_balances (asset_id);

alter table indexer.utxo_set
  add column if not exists asset_id bytea;

alter table indexer.tx_outputs
  add column if not exists asset_id bytea;

alter table indexer.utxo_set
  drop constraint if exists indexer_utxo_set_asset_id_check;

alter table indexer.utxo_set
  add constraint indexer_utxo_set_asset_id_check
  check (asset_id is null or octet_length(asset_id) = 32);

alter table indexer.tx_outputs
  drop constraint if exists indexer_tx_outputs_asset_id_check;

alter table indexer.tx_outputs
  add constraint indexer_tx_outputs_asset_id_check
  check (asset_id is null or octet_length(asset_id) = 32);

create index if not exists indexer_utxo_asset_idx
  on indexer.utxo_set (asset_id);

create index if not exists indexer_utxo_owner_asset_idx
  on indexer.utxo_set (owner_pubkey_hash, asset_id);

create index if not exists indexer_tx_outputs_asset_idx
  on indexer.tx_outputs (asset_id);

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'indexer'
      and t.relname = 'blocks'
      and c.contype = 'c'
  loop
    execute format('alter table indexer.blocks drop constraint %I', rec.conname);
  end loop;
end;
$$;

alter table indexer.blocks
  add constraint indexer_blocks_height_check check (height >= 0);

alter table indexer.blocks
  add constraint indexer_blocks_version_check check (version in (1, 2));

alter table indexer.blocks
  add constraint indexer_blocks_block_hash_check check (octet_length(block_hash) = 32);

alter table indexer.blocks
  add constraint indexer_blocks_prev_block_hash_check check (octet_length(prev_block_hash) = 32);

alter table indexer.blocks
  add constraint indexer_blocks_body_hash_check check (octet_length(body_hash) = 32);

alter table indexer.blocks
  add constraint indexer_blocks_sequencer_pubkey_check check (octet_length(sequencer_pubkey) = 32);

alter table indexer.blocks
  add constraint indexer_blocks_sequencer_signature_check check (octet_length(sequencer_signature) = 64);

alter table indexer.blocks
  add constraint indexer_blocks_tx_count_check check (tx_count >= 1);

alter table indexer.blocks
  add constraint indexer_blocks_timestamp_ms_check check (timestamp_ms >= 0);

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'indexer'
      and t.relname = 'transactions'
      and c.contype = 'c'
  loop
    execute format('alter table indexer.transactions drop constraint %I', rec.conname);
  end loop;
end;
$$;

alter table indexer.transactions
  add constraint indexer_transactions_tx_id_check check (octet_length(tx_id) = 32);

alter table indexer.transactions
  add constraint indexer_transactions_tx_index_check check (tx_index >= 0);

alter table indexer.transactions
  add constraint indexer_transactions_version_check check (version in (1, 2));

alter table indexer.transactions
  add constraint indexer_transactions_tx_type_check
  check (tx_type in ('genesis', 'transfer', 'asset_create', 'mint', 'burn'));

alter table indexer.transactions
  add constraint indexer_transactions_input_count_check check (input_count >= 0);

alter table indexer.transactions
  add constraint indexer_transactions_output_count_check check (output_count >= 0);

alter table indexer.transactions
  add constraint indexer_transactions_raw_tx_check check (octet_length(raw_tx) > 0);

alter table indexer.transactions
  add constraint indexer_transactions_shape_check
  check (
    (version = 1 and (
      (tx_type = 'genesis' and input_count = 0 and output_count > 0)
      or (tx_type = 'transfer' and input_count > 0 and output_count > 0)
    ))
    or
    (version = 2 and (
      (tx_type = 'asset_create' and input_count = 0 and output_count > 0)
      or (tx_type = 'mint' and input_count = 0 and output_count > 0)
      or (tx_type = 'burn' and input_count > 0 and output_count >= 0)
      or (tx_type = 'transfer' and input_count > 0 and output_count > 0)
    ))
  );

drop trigger if exists indexer_assets_no_mutation on indexer.assets;
create trigger indexer_assets_no_mutation
before update or delete on indexer.assets
for each row execute function indexer.reject_mutation();
