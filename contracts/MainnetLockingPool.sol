// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {LockingPool} from "./LockingPool.sol";

/// @dev Preserve the Ethereum pool's existing rules during the forced-exit upgrade.
/// This implementation adds no storage to LockingPool.
contract MainnetLockingPool is LockingPool {
    function _checkVoluntaryExit(address _owner) internal view override {
        super._checkVoluntaryExit(_owner);
        uint256 active = seqStatuses[Status.Active];
        uint256 inactive = seqStatuses[Status.Inactive];
        require(inactive * 3 <= active + inactive, "BFT restriction");
    }

    // The deployed pool checks the current owner's whitelist membership.
    function _checkOwnerTransfer(
        address _owner
    ) internal view override whitelistRequired {
        if (_owner == address(0)) revert NullAddress();
    }
}
