# Worker Chain

TypeScript monorepo for a UTXO ledger where canonical sequencing now lives in one Cloudflare Worker plus one Durable Object, public finalized chain data is published to OnchainDB, and the verifier still rebuilds its own mutable verified read model in PostgreSQL.

## Packages and apps

- `packages/core`: authoritative protocol types, codec, hashing, signing, validation, and replay engine
- `apps/sequencer-api`: Cloudflare Worker entrypoint plus one Durable Object that owns the canonical mempool, replay state, block log, and OnchainDB publication checkpoint
- `apps/publisher`: shared OnchainDB publishing/reading library used by the sequencer and verifier
- `apps/verifier`: replays published blocks from OnchainDB into verifier-owned `indexer.*` tables
- `apps/query-api`: read API backed only by verifier `indexer.*` tables
- `apps/x402-gateway`: Cloudflare Worker + Durable Object quote store that gates verified Query API reads behind demo x402-style Worker Chain payments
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
6. The x402 gateway protects `/paid/*` routes by quoting a Worker Chain payment, verifying the payment proof from sequencer-published OnchainDB data, redeeming the quote once, and then proxying the verified Query API response.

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
  query --> x402[x402 gateway]
  ondb --> x402
  x402 --> readers[Wallets / explorers / apps]
```

## Public OnchainDB model

- `blocks`: canonical block headers, hashes, signature, and ordered `txIds`
- `transactions`: canonical tx ordering plus `rawTxHex` for deterministic verifier replay and x402 payment-proof verification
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
- The x402 gateway is intentionally demo-grade. It uses a fixed treasury owner hash plus a unique exact quote amount to bind payment proofs because the current tx format has no memo/reference field.
- Quote amounts are generated as `PAYMENT_PRICE_UNITS + monotonic quote sequence`. That keeps binding explicit and readable, but it is not a hardened broker-settlement design.

## x402 demo gateway

- `apps/x402-gateway` is a separate Cloudflare Worker with one Durable Object used as the quote and redemption store.
- The gateway only protects verified Query API reads under `/paid/*`. Example: `GET /paid/v2/owners/:owner/assets/:assetId/balance` maps to the verified Query API route `GET /v2/owners/:owner/assets/:assetId/balance` after payment succeeds.
- The first unpaid request returns HTTP `402 Payment Required` with a structured, x402-inspired JSON quote that includes `quoteId`, `amountRaw`, `asset`, `treasuryOwnerPubkeyHash`, expiry, and the retry proof headers `x-payment-quote-id` and `x-payment-tx-id`.
- Clients pay with one Worker Chain `transfer` tx to the configured treasury owner hash for the exact quoted amount, then retry the same protected request with the quote id and tx id.
- The gateway verifies payment from sequencer-published OnchainDB data, not from the sequencer Durable Object directly. It loads the published `transactions` document, decodes `rawTxHex` with `packages/core`, recomputes `txId`, checks that the tx is referenced by a finalized published block, and validates payee, asset, and exact amount.
- Quote redemption is one-time. Expired quotes, reused quotes, reused tx proofs, wrong payees, wrong assets, and wrong amounts are rejected.
- Native OnchainDB broker settlement is not used here. This is a custom-chain demo x402 flow with custom network names `worker-chain-v1` and `worker-chain-v2`.

## x402 env

- `QUERY_API_BASE_URL`: base URL for the verified Query API that the gateway proxies after payment.
- `ONCHAINDB_ENDPOINT`, `ONCHAINDB_APP_ID`, `ONCHAINDB_APP_KEY`, `ONCHAINDB_USER_KEY`, `ONCHAINDB_TIMEOUT_MS`: public finalized proof source used for payment verification.
- `PAYMENT_TREASURY_OWNER_PUBKEY_HASH`: fixed treasury recipient owner hash that every quote binds to.
- `PAYMENT_ASSET_ID`: optional v2 payment asset id. Set this for the recommended multi-asset payment lane; leave it blank only for native demo mode.
- `PAYMENT_PRICE_UNITS`: base quote amount in chain units before the unique quote sequence is added.
- `QUOTE_TTL_MS`: quote lifetime in milliseconds.
- `QUOTE_STORE_DO`: Cloudflare Durable Object binding declared in `apps/x402-gateway/wrangler.toml`.

## Local development

Copy the Node env file, the sequencer Worker env file, and the x402 Worker env file, install dependencies, start the verifier DB, run migrations, and then start the stack:

```bash
cp .env.example .env
cp .dev.vars.example .dev.vars
cp apps/x402-gateway/.dev.vars.example apps/x402-gateway/.dev.vars
npm install
npm run local:up
npm run local:wait
npm run migrate
npm run onchaindb:bootstrap
npm run dev
```

Notes:

- `npm run dev` starts Wrangler local dev for the sequencer Worker and the x402 gateway Worker plus the verifier and query API.
- The x402 gateway runs on port `3002` by default and reads local Worker env from `apps/x402-gateway/.dev.vars`.
- For the recommended v2 demo, create or reuse a v2 asset, set `PAYMENT_ASSET_ID` in `apps/x402-gateway/.dev.vars`, and restart `npm run dev:x402`.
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
- `npm run dev:x402`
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
- x402 Gateway: `GET /paid/*` returns `402` until a valid `x-payment-quote-id` + `x-payment-tx-id` proof pair unlocks the matching verified Query API route
- Query: `GET /v1/blocks/:height`
- Query: `GET /v1/tx/:txId`
- Query: `GET /v1/owners/:ownerPubkeyHash/balance`
- Query: `GET /v1/owners/:ownerPubkeyHash/utxos`
- Query: `GET /v2/assets/:assetId/supply`
- Query: `GET /v2/owners/:ownerPubkeyHash/balances`
- Query: `GET /v2/owners/:ownerPubkeyHash/assets/:assetId/balance`
- Query: `GET /v2/owners/:ownerPubkeyHash/assets/:assetId/utxos`

## Deploy

- Deploy the sequencer Worker with `wrangler deploy --config wrangler.toml`.
- Deploy the x402 gateway Worker with `wrangler deploy --config apps/x402-gateway/wrangler.toml`.
- Deploy the verifier and query API as Node services with the values from `.env`.
- Point `QUERY_API_BASE_URL` in the x402 gateway to the deployed verified Query API origin, not to OnchainDB.
- Point the x402 gateway `ONCHAINDB_*` values at the same public finalized OnchainDB app the sequencer publishes to. Set `ONCHAINDB_USER_KEY` when reads require Auto-Pay.
- Set `PAYMENT_TREASURY_OWNER_PUBKEY_HASH` to the treasury owner hash that receives paid requests, and set `PAYMENT_ASSET_ID` to a v2 asset id for the recommended multi-asset demo lane.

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
- x402 integration tests cover unpaid `402` responses, valid finalized payment unlocks, wrong amount/asset/payee rejection, quote expiry, duplicate redemption rejection, and proxying the verified Query API response after payment.

```bash
npm test
```
