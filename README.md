# Metis Sequencer Contracts

Ethereum smart contracts that power the Metis sequencer.

Users can apply to become a sequencer node by locking metis tokens, and they can also unlock tokens and exit the sequencer node.

Administrators can distribute rewards and update parameters related to reward distribution.

![This is the overall structure diagram](/images/metis_arch.png)

Main contract code function introduction:

1. LockingPool: This contract is a main function contract, allowing users to lock tokens to apply to become a sequencer, receive rewards, unlock tokens to exit the sequencer, reward distribution, and other management functions can refer to the contract source code.
2. LockingInfo: This contract keeps locked tokens information for LockingPool
3. MetisSequencerSet: This contract controls blocks production on metis layer2

## L1 rewards for forced exits

Only forced exits initiated after both upgrades settle rewards on Ethereum.
Regular `withdrawRewards`, voluntary `unlock` and exits already in progress
keep the original bridge route for positive rewards. Owners cannot configure
a separate L1 recipient.

### Ethereum upgrade order

1. Upgrade the existing `LockingInfo` proxy to `LockingInfo`. This appends
   `isForcedExit` at slot 111 to the deployed mainnet layout.
2. Upgrade the existing `LockingPool` proxy to **`MainnetLockingPool`**.
   It adds no storage and preserves Ethereum's voluntary exit BFT check and
   current-owner whitelist check on ownership transfers. The deployment
   script selects this implementation for the `mainnet` network.

Use one governance batch in this order where possible. Neither proxy needs
an initializer call. Avoid the broad `l1` deployment tag. Keep both upgrades
in place until all forced exits have been claimed.

### Forcing and claiming an exit

1. Check `LockingPool.sequencers(id).owner` and remaining network capacity.
   For contract owners, verify how they will call `unlockClaim` and distribute
   the METIS they receive. Forced exits bypass the voluntary exit BFT check.
2. The pool owner calls `forceUnlock(id, 0)` with zero ETH. Pending METIS
   goes directly to the sequencer owner recorded at execution. The L2
   recipient can be zero and stays unchanged. Check `RewardPaidOnL1` and
   `ClaimRewards` for positive payouts. Verify `LockingInfo.isForcedExit(id)`
   even when no rewards were due. Principal stays locked.
3. At or after `unlockClaimTime`, the whitelisted sequencer owner calls
   `unlockClaim(id, 0)` with zero ETH while the pool is unpaused. The owner
   receives principal and any later rewards on L1. Success clears the flag.
   Both stages reject ETH and revert on failed transfers without using the
   bridge. The L1 Messenger can remain paused throughout.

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
