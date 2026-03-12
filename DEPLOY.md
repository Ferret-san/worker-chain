# Deploy Guide

This repository deploys as a small multi-service stack:

- Cloudflare Worker + one Durable Object sequencer: canonical writer
- OnchainDB app: public finalized chain publication layer
- PostgreSQL: verifier-owned mutable verified indexes
- Verifier service: replays public finalized data into PostgreSQL
- Query API: serves only verifier-owned data
- Optional x402 gateway Worker + one Durable Object: protects verified Query API reads behind demo Worker Chain payments

The recommended demo deployment for paid reads is `CHAIN_VERSION=2` with a dedicated v2 payment asset.

## 1. Prerequisites

- Node.js + npm
- Cloudflare account + Wrangler auth
- One OnchainDB app with `appId` and `appKey`
- PostgreSQL for the verifier
- A sequencer keypair
- An admin token for v1 bootstrap and v2 admin tx submission

Install dependencies first:

```bash
npm install
```

## 2. Environment and secrets

There are three env surfaces:

- Root `.env`: verifier, query API, scripts, OnchainDB bootstrap
- Root `.dev.vars`: local sequencer Worker dev
- `apps/x402-gateway/.dev.vars`: local x402 gateway Worker dev

For production, configure the same values in your process manager and Cloudflare Worker settings.

### Shared chain values

- `CHAIN_ID`
- `CHAIN_VERSION`
- `SEQUENCER_PUBLIC_KEY_HEX`
- `SEQUENCER_PRIVATE_KEY_HEX`
- `ADMIN_TOKEN`
- `MAX_INPUTS`
- `MAX_OUTPUTS`
- `MAX_TX_BYTES`
- `MAX_FUTURE_SKEW_MS`

### OnchainDB values

- `ONCHAINDB_ENDPOINT`
- `ONCHAINDB_APP_ID`
- `ONCHAINDB_APP_KEY`
- `ONCHAINDB_USER_KEY` optional
- `ONCHAINDB_TIMEOUT_MS`

Notes:

- `ONCHAINDB_USER_KEY` can be blank; it is optional.
- `ONCHAINDB_APP_KEY` is normally required for index creation and publication.

### Verifier / Query API values

- `VERIFIER_DATABASE_URL`
- `VERIFY_INTERVAL_MS`
- `VERIFIER_REBUILD_ON_START`
- `QUERY_PORT`
- `HOST`

### x402 gateway values

- `QUERY_API_BASE_URL`
- `PAYMENT_TREASURY_OWNER_PUBKEY_HASH`
- `PAYMENT_ASSET_ID` optional, but recommended for `CHAIN_VERSION=2`
- `PAYMENT_PRICE_UNITS`
- `QUOTE_TTL_MS`

The x402 gateway is demo-grade. Quote binding uses:

- one fixed treasury owner hash
- one unique exact quote amount per quote

That is necessary because current tx formats do not include a memo/reference field.

## 3. Provision OnchainDB collections

After setting root `.env`, create the public indexes and collections:

```bash
npm run onchaindb:bootstrap
```

This provisions the public finalized collections used by the sequencer and verifier:

- `blocks`
- `transactions`
- `tx_inputs`
- `tx_outputs`
- `assets`

## 4. Provision PostgreSQL and run migrations

Point `VERIFIER_DATABASE_URL` at your PostgreSQL instance, then run:

```bash
npm run migrate
```

## 5. Deploy the sequencer Worker

The sequencer uses the root `wrangler.toml` and one Durable Object binding:

```bash
wrangler deploy --config wrangler.toml
```

Configure these Worker vars/secrets in Cloudflare before deploy:

- chain config vars
- sequencer keypair
- admin token
- `ONCHAINDB_*`

Smoke test the deployed sequencer:

```bash
curl -s https://<sequencer-domain>/healthz
```

## 6. Initialize chain state

### V1 deployment

V1 must be bootstrapped once with a genesis block.

You can use the existing helper against a remote sequencer by overriding the base URL:

```bash
npm run seed:local -- \
  --sequencer-api https://<sequencer-domain> \
  --admin-token <admin-token> \
  --allocations tests/fixtures/genesis-allocations.json
```

Or generate a custom genesis artifact first:

```bash
npm run seed:genesis -- \
  --chain-id <chain-id> \
  --sequencer-public-key <sequencer-pubkey-hex> \
  --sequencer-private-key <sequencer-privkey-hex> \
  --allocations path/to/allocations.json
```

### V2 deployment

V2 starts empty. There is no genesis bootstrap.

Create an asset for the first demo flow:

```bash
npm run asset:create -- \
  --sequencer-api https://<sequencer-domain> \
  --admin-token <admin-token> \
  --to-wallet wallets/alice.json \
  --amount 1000
```

Save the returned `assetIdHex`; you will use it for v2 transfers and the x402 payment lane.

## 7. Deploy the verifier

Build and run the verifier as a long-running Node service:

```bash
npm run build --workspace @worker-chain/verifier
npm run start --workspace @worker-chain/verifier
```

The verifier:

- reads finalized public blocks from OnchainDB
- replays them with `@worker-chain/core`
- writes verified indexes into PostgreSQL

If you need a full rebuild after schema or data resets, set `VERIFIER_REBUILD_ON_START=true` or rebuild manually before starting.

## 8. Deploy the Query API

Build and run the Query API as a long-running Node service:

```bash
npm run build --workspace @worker-chain/query-api
npm run start --workspace @worker-chain/query-api
```

Smoke test it:

```bash
curl -s https://<query-api-domain>/v1/blocks/0
```

The Query API must point only at the verifier PostgreSQL database. It must not serve raw OnchainDB data directly.

## 9. Deploy the x402 gateway

The x402 gateway is a separate Cloudflare Worker in `apps/x402-gateway/wrangler.toml`.

Deploy it with:

```bash
wrangler deploy --config apps/x402-gateway/wrangler.toml
```

Configure these Worker vars/secrets in Cloudflare:

- `QUERY_API_BASE_URL=https://<query-api-domain>`
- `CHAIN_VERSION=2` for the recommended demo
- `ONCHAINDB_*` pointing at the same public app used by the sequencer
- `PAYMENT_TREASURY_OWNER_PUBKEY_HASH`
- `PAYMENT_ASSET_ID=<assetIdHex>` for the recommended v2 payment lane
- `PAYMENT_PRICE_UNITS`
- `QUOTE_TTL_MS`

Smoke test it:

```bash
curl -s -i https://<x402-domain>/paid/v2/owners/<owner-hash>/assets/<asset-id>/balance
```

An unpaid request should return `402 Payment Required` with a structured quote.

## 10. Recommended deployment order

1. `npm install`
2. Configure `.env` and Worker vars/secrets
3. `npm run onchaindb:bootstrap`
4. `npm run migrate`
5. Deploy sequencer Worker
6. Initialize chain state (`seed:local` for v1 or `asset:create` for v2)
7. Start verifier
8. Start Query API
9. Deploy x402 gateway
10. Run smoke tests

## 11. Local stack commands

For a full local stack:

```bash
cp .env.example .env
cp .dev.vars.example .dev.vars
cp apps/x402-gateway/.dev.vars.example apps/x402-gateway/.dev.vars
npm run local:up
npm run local:wait
npm run migrate
npm run onchaindb:bootstrap
npm run dev
```

Helpful commands:

```bash
npm test
npm run build
npm run wallet:create -- --out wallets/alice.json
npm run wallet:create -- --out wallets/bob.json
```

## 12. Demo flows

### Demo A: V1 transfer

Use `CHAIN_VERSION=1`, bootstrap genesis, then create wallets and send a transfer:

```bash
npm run wallet:create -- --out wallets/alice.json
npm run wallet:create -- --out wallets/bob.json
npm run seed:local
npm run tx:transfer -- --from-wallet wallets/alice.json --to-wallet wallets/bob.json --amount 25
npm run wallet:balance -- --wallet wallets/bob.json
```

### Demo B: V2 asset lifecycle

Use `CHAIN_VERSION=2` and run:

```bash
npm run wallet:create -- --out wallets/alice.json
npm run wallet:create -- --out wallets/bob.json

npm run asset:create -- --to-wallet wallets/alice.json --amount 1000
npm run asset:mint -- --asset-id <assetId> --to-wallet wallets/alice.json --amount 500
npm run tx:transfer -- --version 2 --asset-id <assetId> --from-wallet wallets/alice.json --to-wallet wallets/bob.json --amount 25
npm run asset:burn -- --from-wallet wallets/alice.json --asset-id <assetId> --amount 10
```

Useful verified reads:

```bash
curl -s http://127.0.0.1:3001/v2/assets/<assetId>/supply
curl -s http://127.0.0.1:3001/v2/owners/<owner-hash>/balances
curl -s http://127.0.0.1:3001/v2/owners/<owner-hash>/assets/<assetId>/balance
```

### Demo C: x402 paid verified query

Recommended setup:

- `CHAIN_VERSION=2`
- `PAYMENT_ASSET_ID` set to a real v2 asset id
- payer wallet funded with that asset
- x402 gateway running on `http://127.0.0.1:3002`

1. Request a protected verified route and save the quote:

```bash
curl -s http://127.0.0.1:3002/paid/v2/owners/<owner-hash>/assets/<assetId>/balance
```

The response includes:

- `payment.quoteId`
- `payment.amountRaw`
- `payment.asset`
- `payment.treasuryOwnerPubkeyHash`

2. Pay the exact quoted amount to the treasury owner hash in one transfer tx:

```bash
npm run tx:transfer -- --version 2 \
  --asset-id <payment-asset-id> \
  --from-wallet wallets/alice.json \
  --to-owner <PAYMENT_TREASURY_OWNER_PUBKEY_HASH> \
  --amount <quoted-amount>
```

3. Retry the protected request with the quote id and payment tx id:

```bash
curl -s \
  -H "x-payment-quote-id: <quoteId>" \
  -H "x-payment-tx-id: <payment-tx-id>" \
  http://127.0.0.1:3002/paid/v2/owners/<owner-hash>/assets/<assetId>/balance
```

Expected behavior:

- unpaid request: `402`
- valid payment proof from published finalized data: proxied Query API response
- expired quote: rejected
- reused quote: rejected
- wrong payee / wrong asset / wrong amount: rejected

## 13. Verification checklist

After deployment, confirm all of these:

- Sequencer `GET /healthz` responds
- OnchainDB contains published `blocks` and `transactions`
- Verifier advances `last_verified_height`
- Query API serves expected verified balances and tx lookups
- x402 gateway returns `402` for unpaid `/paid/*` routes
- one valid finalized payment unlocks the matching verified Query API response exactly once

## 14. Operational notes

- The sequencer Durable Object is the canonical authority; do not bypass it for writes.
- The verifier and Query API trust boundary must stay intact: Query API serves verifier-owned data only.
- The x402 gateway uses OnchainDB as the public finalized proof source for payment verification, not the sequencer Durable Object.
- The x402 flow is intentionally demo-grade and custom to Worker Chain; it is x402-inspired, not native OnchainDB broker settlement.
