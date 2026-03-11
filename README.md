# Worker Chain

TypeScript monorepo for a UTXO ledger where canonical sequencing now lives in one Cloudflare Worker plus one Durable Object, public finalized chain data is published to OnchainDB, and the verifier still rebuilds its own mutable verified read model in PostgreSQL.

## Packages and apps

- `packages/core`: authoritative protocol types, codec, hashing, signing, validation, and replay engine
- `apps/sequencer-api`: Cloudflare Worker entrypoint plus one Durable Object that owns the canonical mempool, replay state, block log, and OnchainDB publication checkpoint
- `apps/publisher`: shared OnchainDB publishing/reading library used by the sequencer and verifier
- `apps/verifier`: replays published blocks from OnchainDB into verifier-owned `indexer.*` tables
- `apps/query-api`: read API backed only by verifier `indexer.*` tables
- `db/migrations`: verifier/indexer migrations
- `scripts/create-genesis.ts`: builds a v1 genesis block artifact and can bootstrap the Worker

## Protocol versions

- `CHAIN_VERSION=1`: fixed-supply single-asset chain with genesis at height `0`
- `CHAIN_VERSION=2`: additive multi-asset chain with `asset_create`, `mint`, `burn`, and asset-aware `transfer`

## Protocol highlights

- No fees, no reorgs, no smart contracts, no timelocks
- V1 hashing, signing, and encoding remain unchanged
- V2 behavior remains additive and backwards-compatible with v1 rules
- Internal core types use `bigint` and `Uint8Array`
- JSON APIs use lowercase hex for bytes and decimal strings for bigint values
- `owner_pubkey_hash = sha256("WC/ADDR/V1" || pubkey)`
- `tx_id = sha256("WC/TXID/V1" || encodeTxBody(tx))`
- Input `i` signs `"WC/TXSIG/V1" || tx_id || u32be(i)`
- `body_hash = sha256("WC/BODY/V1" || u32be(txCount) || tx_ids...)`
- `block_hash = sha256("WC/BLOCK/V1" || encodeBlockHeader(header))`
- Sequencer signs `"WC/BLOCKSIG/V1" || block_hash`

## Architecture

1. A Cloudflare Worker forwards every sequencer request to one named Durable Object instance.
2. That Durable Object is the only canonical writer. It owns mempool admission, deterministic ordering, replay-state mutation, block building, finalized block storage, and the OnchainDB publication checkpoint.
3. After each finalized block is sealed, the Durable Object publishes canonical block, transaction, input, output, and asset documents to OnchainDB in strict height order.
4. The verifier reads finalized blocks back from OnchainDB, recomputes hashes and signatures with `packages/core`, records divergence alerts, and rebuilds its own mutable verified index DB.
5. The query API serves only the verifier-owned verified read model; it never serves unverified public OnchainDB data directly.

```mermaid
flowchart LR
  user[Wallet / Client] --> submit[Submit raw tx]
  submit --> worker[Cloudflare Worker entrypoint]
  worker --> do[Single Durable Object sequencer]

  core[packages/core\n deterministic validation + replay] --> do
  core --> verifier[Verifier]

  admin[Admin bootstrap / admin txs] --> worker

  do --> state[Canonical DO state\n mempool + replay state + blocks + publication cursor]
  do --> publish[Publish finalized block in height order]
  publish --> ondb[OnchainDB public collections]

  ondb --> verifier
  verifier --> verifieddb[Verifier PostgreSQL\n verified indexes + checkpoints + alerts]
  verifieddb --> query[Query API]
  query --> readers[Wallets / explorers / apps]
```

## Public OnchainDB model

- `blocks`: canonical block headers, hashes, signature, and ordered `txIds`
- `transactions`: canonical tx ordering plus `rawTxHex` for deterministic verifier replay
- `tx_inputs`: exploded input witnesses for public inspection
- `tx_outputs`: exploded outputs including optional `assetId`
- `assets`: canonical asset creation metadata for v2

All collections are created with explicit indexes through `@onchaindb/sdk` before publication.

```mermaid
flowchart TD
  blocks[blocks\n one document per height\n ordered txIds + block hashes] --> scan[Verifier scans heights 0..N]
  transactions[transactions\n rawTxHex + txIndex + txType] --> scan
  txInputs[tx_inputs\n prevTxId + prevOutputIndex + witness data] --> replay[Replay with packages/core]
  txOutputs[tx_outputs\n amount + ownerPubkeyHash + optional assetId] --> replay
  assets[assets\n asset creation metadata for v2] --> replay

  scan --> replay
  transactions --> replay

  replay --> spend[Each tx_input spends one prior tx_output]
  replay --> create[Each tx_output creates one new UTXO]
  spend --> utxos[Verifier UTXO set]
  create --> utxos

  utxos --> balances[Verified balances / asset balances / supplies]
  balances --> querydb[Verifier read model in PostgreSQL]
```

## Notable documented deviations and tradeoffs

- V1 genesis is now a one-time admin bootstrap into the Durable Object via `POST /admin/bootstrap` or `npm run seed:local`; block semantics are unchanged.
- The separate publisher runtime is removed. `apps/publisher` is now a shared OnchainDB library because publication happens inside the sequencer Durable Object.
- The reference Durable Object stores one structured snapshot containing replay state, pending mempool entries, finalized block log, and publication checkpoint. This keeps recovery logic explicit and readable, at the cost of a less chunked storage layout than a production-scale implementation might choose.
- `packages/core` now uses runtime-portable SHA-256 and hex helpers so the same deterministic engine works in both Node and Cloudflare Workers.
- `ONCHAINDB_USER_KEY` is optional. Add it when your OnchainDB deployment requires Auto-Pay for reads or writes.

## Local development

Copy both env files, install dependencies, start the verifier DB, run migrations, and then start the stack:

```bash
cp .env.example .env
cp .dev.vars.example .dev.vars
npm install
npm run local:up
npm run local:wait
npm run migrate
npm run onchaindb:bootstrap
npm run dev
```

Notes:

- `npm run dev` starts Wrangler local dev for the Worker sequencer plus the verifier and query API.
- With `CHAIN_VERSION=1`, bootstrap genesis once after the Worker is up:

```bash
npm run seed:local
```

- With `CHAIN_VERSION=2`, do not seed genesis; the chain starts empty until you submit an admin `asset_create` transaction.
- Docker is only used for the verifier PostgreSQL instance now.

## Commands

- `npm run migrate`
- `npm run onchaindb:bootstrap`
- `npm run seed:genesis -- --chain-id ... --sequencer-public-key ... --sequencer-private-key ... --allocations path/to/allocations.json`
- `npm run seed:local`
- `npm run local:reset`
- `npm run chain:start`
- `npm run chain:run`
- `npm run build`
- `npm test`
- `npm run wallet:create -- --out wallets/alice.json`
- `npm run wallet:balance -- --wallet wallets/alice.json`
- `npm run wallet:utxos -- --wallet wallets/alice.json`
- `npm run asset:create -- --to-wallet wallets/alice.json --amount 1000`
- `npm run asset:mint -- --asset-id <assetId> --to-wallet wallets/alice.json --amount 500`
- `npm run asset:burn -- --from-wallet wallets/alice.json --asset-id <assetId> --amount 25`
- `npm run tx:create -- --from-wallet wallets/alice.json --to-wallet wallets/bob.json --amount 25 --out txs/alice-to-bob.json`
- `npm run tx:send -- --tx-file txs/alice-to-bob.json`
- `npm run tx:transfer -- --from-wallet wallets/alice.json --to-wallet wallets/bob.json --amount 25`
- `npm run tx:burst -- --from-wallet wallets/alice.json --to-wallet wallets/bob.json --amount 5 --count 5`

## HTTP API

- Sequencer Worker: `POST /v1/tx` with `{ "rawTxHex": "..." }`
- Sequencer Worker: `POST /v2/tx` for signed v2 `transfer` and `burn`
- Sequencer Worker: `POST /v2/admin/tx` for admin `asset_create` and `mint` with `x-admin-token`
- Sequencer Worker: `POST /admin/bootstrap` for one-time v1 genesis bootstrap with `x-admin-token`
- Query: `GET /v1/blocks/:height`
- Query: `GET /v1/tx/:txId`
- Query: `GET /v1/owners/:ownerPubkeyHash/balance`
- Query: `GET /v1/owners/:ownerPubkeyHash/utxos`
- Query: `GET /v2/assets/:assetId/supply`
- Query: `GET /v2/owners/:ownerPubkeyHash/balances`
- Query: `GET /v2/owners/:ownerPubkeyHash/assets/:assetId/balance`
- Query: `GET /v2/owners/:ownerPubkeyHash/assets/:assetId/utxos`

## Allocation file format

`scripts/create-genesis.ts` expects a JSON array. Each item needs a decimal-string `amount` and either `pubkeyHex` or `ownerPubkeyHashHex`.

```json
[
  {
    "pubkeyHex": "79b5562e8fe654f94078b112e8a98ba7901f853ae695bed7e0e3910bad049664",
    "amount": "1000"
  }
]
```

## Testing

- Core unit tests cover v1 and v2 codec, hashes, tx ids, block hashes, signature verification, replay, and negative validation cases.
- Integration tests cover Worker tx submission, Durable Object sealing, publication to a realistic public-store abstraction, verifier catch-up, and query serving from verified state.

```bash
npm test
```
