// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ISequencerInfo} from "./ISequencerInfo.sol";

/// @dev Read-only subset of the deployed LockingPool.
interface ILockingPoolView {
    function whitelist(address operator) external view returns (bool);

    // The getter returns 13 fields. Group the eight leading uint256 values
    // (amount through nonce) as a fixed array to preserve the ABI encoding
    // without exceeding the Solidity 0.8.24 stack limit.
    function sequencers(
        uint256 seqId
    )
        external
        view
        returns (
            uint256[8] memory counters,
            address owner,
            address signer,
            bytes memory pubkey,
            address rewardRecipient,
            ISequencerInfo.Status status
        );
}
