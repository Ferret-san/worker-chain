# V2 Multi-Asset Plan

This repository's current authoritative protocol is v1: single-asset, fixed-supply, genesis-only issuance. To preserve that baseline, multi-asset mutable-supply support should be added as a parallel v2 lane rather than replacing v1.

## Proposed v2 defaults

- Preserve v1 exactly as-is.
- Introduce protocol `version = 2`.
- Add `assetId` to every v2 output and UTXO.
- Add v2 transaction kinds:
  - `asset_create`: creates a new asset and initial supply
  - `mint`: increases an existing asset supply
  - `burn`: decreases an existing asset supply
  - `transfer`: moves one or more assets with per-asset value conservation
- Keep `p2pkh_ed25519` locks unchanged.
- Keep one sequencer / one chain / no reorgs unchanged.

## Suggested validation rules

- `asset_create`
  - allowed only in v2
  - `0` inputs, `1+` outputs
  - all outputs must share the same `assetId`
  - `assetId` must not already exist
  - initial supply = sum(outputs)
- `mint`
  - allowed only in v2
  - `0` inputs, `1+` outputs
  - all outputs must share the same existing `assetId`
  - minted amount = sum(outputs)
- `burn`
  - allowed only in v2
  - `1+` inputs, `0+` outputs
  - inputs and outputs must all reference the same existing `assetId`
  - burned amount = sum(inputs for asset) - sum(outputs for asset)
  - burned amount must be `> 0`
- `transfer`
  - allowed in v1 and v2
  - v2 outputs include `assetId`
  - for each asset independently: `sum(inputs[asset]) == sum(outputs[asset])`

## Authority default

To avoid breaking the current raw-tx API, the simplest operational default is:

- public clients may submit signed `transfer` and `burn`
- `asset_create` and `mint` are sequencer-admin operations
- the sequencer enforces that policy at admission time (operational policy, not block hashing semantics)

That keeps the protocol deterministic while avoiding a larger witness redesign in the first v2 cut.

## Schema changes needed

- new append-only canonical table `chain.assets`
- add `asset_id bytea` to:
  - `chain.tx_outputs`
  - `indexer.utxo_set`
  - `indexer.tx_outputs`
- add mutable index tables:
  - `indexer.asset_supplies`
  - `indexer.asset_balances`
- widen `version` checks from `= 1` to `in (1, 2)` where appropriate
- widen `tx_type` checks to include v2 kinds
- allow `output_count = 0` for `burn`

## Service changes needed

- `packages/core`
  - add v2 types/codecs/hash helpers/validation/replay beside v1
- `sequencer-api`
  - decode both v1 and v2 raw txs
  - enforce admin-only admission for supply-changing txs
- sequencer publication layer
  - publish `blocks`, `transactions`, `tx_inputs`, `tx_outputs`, and `assets` to OnchainDB in strict height order
- `verifier`
  - rebuild asset-aware UTXO, balances, and circulating supply indexes
- `query-api`
  - add asset-aware endpoints for balances, utxos, and supply
- wallet scripts
  - include `assetId` in transfer creation and add admin helpers for create/mint/burn

## Recommended implementation order

1. Add v2 core types/encoding/validation.
2. Add schema migration for assets and asset-aware outputs/indexes.
3. Upgrade verifier and query read models.
4. Upgrade sequencer publication and verifier catch-up for OnchainDB.
5. Add asset-aware scripts and integration tests.
