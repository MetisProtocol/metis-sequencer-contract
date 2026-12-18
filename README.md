# Metis Sequencer Contracts

Ethereum smart contracts that power the Metis sequencer.

Users can apply to become a sequencer node by locking metis tokens, and they can also unlock tokens and exit the sequencer node.

Administrators can distribute rewards and update parameters related to reward distribution.

![This is the overall structure diagram](/images/metis_arch.png)

Main contract code function introduction:

1. LockingPool: This contract is a main function contract, allowing users to lock tokens to apply to become a sequencer, receive rewards, unlock tokens to exit the sequencer, reward distribution, and other management functions can refer to the contract source code.
2. LockingInfo: This contract keeps locked tokens information for LockingPool
3. MetisSequencerSet: This contract controls blocks production on metis layer2

## Optional L1 reward payouts

This change upgrades only the **LockingInfo** escrow proxy. The deployed Ethereum
LockingPool retains its BFT exit check. The pool source on this branch differs
from that deployment. Avoid the broad `l1` deployment tag for this upgrade.
The escrow appends one mapping at slot 111 and needs no initializer call.

The default reward path is unchanged. Each whitelisted sequencer owner can
choose a separate Ethereum METIS payee. Verify control of that address on
Ethereum, especially for Safes and distribution contracts.

Authorization uses the owner recorded in `LockingPool.sequencers(id)` while
the node is active or awaiting its final claim. The legacy pool can associate
several nodes with one owner, and `seqOwners(owner)` only holds one ID.
During the final claim the pool marks the node unlocked before calling the
escrow, so the escrow uses the owner already authenticated by the pool.

1. Check the existing pool's `sequencers(id).rewardRecipient`. The pool requires a
   nonzero L2 recipient even for L1 payouts. If needed, set a valid L2 recipient
   using `LockingPool.setSequencerRewardRecipient` while the node is active.
2. As the sequencer owner, call `LockingInfo.setL1RewardRecipient(id, payee)`
   on the escrow proxy. Read back `LockingInfo.l1RewardRecipient(id)` and
   verify it matches the intended L1 payee. Zero selects the original L2 route.
   A contract owner must be able to make this call.
3. Use the existing pool methods with zero ETH and zero L2 gas for L1 payouts.
   `withdrawRewards`, `unlock`, and `forceUnlock` pay outstanding rewards on L1.
   After the exit delay, `unlockClaim` returns principal to the owner and pays
   any later rewards to the L1 payee. The pool's eligibility rules still apply.
   With zero pending rewards, `withdrawRewards` skips the escrow entirely, so
   the escrow cannot reject ETH accidentally attached to that call.
4. Check the METIS transfer and `RewardPaidOnL1` for a positive L1 payout.
   The existing `ClaimRewards` event reports the actual payee. A failed token
   transfer reverts the operation. It never retries through the bridge.

Changing the L2 recipient does not edit the L1 setting. The setting is bound
to the registering owner. Review both destinations after any ownership change.
A whitelisted owner may change or clear the L1 setting during the exit delay.
Finalization clears it. Previously submitted bridge messages are unaffected.

### Preparing a forced exit on the deployed Ethereum pool

The pool forwards the entire `msg.value` to the escrow. The escrow selects the
reward route at execution time. A change during multisig signing or before
inclusion can invalidate the signed fee or change where the rewards go.

1. Check the active node's `owner` and `rewardRecipient` in
   `LockingPool.sequencers(id)`. If the L2 recipient is zero, the owner must
   set it while still whitelisted. Even a forced L1 exit requires this field.
2. To prevent the owner from switching routes, have the pool admin call
   `LockingPool.setWhitelist(owner, false)` and wait for confirmation in an
   earlier block. This affects every node owned by that address and preserves
   the existing L1 payee. The owner can still change the route before a public
   MultiSend that bundles removal and `forceUnlock` is included.
3. Before collecting signatures for `LockingPool.forceUnlock(id, l2Gas)`,
   confirm the owner is unchanged and `whitelist(owner)` is false. Recheck
   the status, L2 recipient, pending reward and `LockingInfo.l1RewardRecipient(id)`.
   - For a nonzero L1 payee, use zero ETH and zero L2 gas. Any ETH reverts
     with `UnexpectedBridgeFee`, even with no pending reward.
   - With no L1 payee and no reward, send zero ETH. The escrow skips the bridge
     and would retain any ETH sent with the call.
   - With no L1 payee and a positive reward, stop if the Messenger blocks bridge
     deposits. Removing the owner from the whitelist cannot force an L1 payout.
     If deposits are enabled, use the current bridge gas limit and fee quote.
     The fee can be zero.
4. Simulate the exact call again before execution. Rewards can still accrue.
   Plan for the admin to restore whitelist access before the owner calls
   `unlockClaim` to recover principal. Restoring access also lets the owner
   change the payee for any later rewards.

The tests in `ts-src/test/L1Rewards.ts` use the saved mainnet proxy and
implementation bytecode and exercise an escrow-only upgrade locally.

# Example

Deploy

```console
$ cp .env.example .env
$ # Edit the .env with correct values
$ # deploy L1 contracts
$ npx hardhat deploy --network holesky --tags l1
$ # deploy L2 contracts
$ npx hardhat deploy --network metis-holesky --tags l2
```

Verify

```console
$ npx hardhat etherscan-verify --network holesky
$ npx hardhat etherscan-verify --network metis-holesky
```
