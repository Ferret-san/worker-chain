create table if not exists chain.assets (
  asset_id bytea primary key check (octet_length(asset_id) = 32),
  created_in_tx_id bytea not null unique references chain.transactions(tx_id),
  created_in_block_height bigint not null references chain.blocks(height),
  inserted_at timestamptz not null default now()
);

alter table chain.tx_outputs
  add column if not exists asset_id bytea;

drop index if exists chain_tx_outputs_asset_idx;
create index if not exists chain_tx_outputs_asset_idx
  on chain.tx_outputs (asset_id);

drop index if exists chain_tx_outputs_owner_asset_idx;
create index if not exists chain_tx_outputs_owner_asset_idx
  on chain.tx_outputs (owner_pubkey_hash, asset_id);

drop index if exists chain_assets_created_height_idx;
create index if not exists chain_assets_created_height_idx
  on chain.assets (created_in_block_height);

alter table chain.tx_outputs
  drop constraint if exists chain_tx_outputs_asset_id_check;

alter table chain.tx_outputs
  add constraint chain_tx_outputs_asset_id_check
  check (asset_id is null or octet_length(asset_id) = 32);

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'chain'
      and t.relname = 'blocks'
      and c.contype = 'c'
  loop
    execute format('alter table chain.blocks drop constraint %I', rec.conname);
  end loop;
end;
$$;

alter table chain.blocks
  add constraint chain_blocks_height_check check (height >= 0);

alter table chain.blocks
  add constraint chain_blocks_version_check check (version in (1, 2));

alter table chain.blocks
  add constraint chain_blocks_block_hash_check check (octet_length(block_hash) = 32);

alter table chain.blocks
  add constraint chain_blocks_prev_block_hash_check check (octet_length(prev_block_hash) = 32);

alter table chain.blocks
  add constraint chain_blocks_body_hash_check check (octet_length(body_hash) = 32);

alter table chain.blocks
  add constraint chain_blocks_sequencer_pubkey_check check (octet_length(sequencer_pubkey) = 32);

alter table chain.blocks
  add constraint chain_blocks_sequencer_signature_check check (octet_length(sequencer_signature) = 64);

alter table chain.blocks
  add constraint chain_blocks_tx_count_check check (tx_count >= 1);

alter table chain.blocks
  add constraint chain_blocks_timestamp_ms_check check (timestamp_ms >= 0);

do $$
declare
  rec record;
begin
  for rec in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'chain'
      and t.relname = 'transactions'
      and c.contype = 'c'
  loop
    execute format('alter table chain.transactions drop constraint %I', rec.conname);
  end loop;
end;
$$;

alter table chain.transactions
  add constraint chain_transactions_tx_id_check check (octet_length(tx_id) = 32);

alter table chain.transactions
  add constraint chain_transactions_tx_index_check check (tx_index >= 0);

alter table chain.transactions
  add constraint chain_transactions_version_check check (version in (1, 2));

alter table chain.transactions
  add constraint chain_transactions_tx_type_check
  check (tx_type in ('genesis', 'transfer', 'asset_create', 'mint', 'burn'));

alter table chain.transactions
  add constraint chain_transactions_input_count_check check (input_count >= 0);

alter table chain.transactions
  add constraint chain_transactions_output_count_check check (output_count >= 0);

alter table chain.transactions
  add constraint chain_transactions_raw_tx_check check (octet_length(raw_tx) > 0);

alter table chain.transactions
  add constraint chain_transactions_shape_check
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

drop trigger if exists chain_assets_no_mutation on chain.assets;
create trigger chain_assets_no_mutation
before update or delete on chain.assets
for each row execute function chain.reject_mutation();
