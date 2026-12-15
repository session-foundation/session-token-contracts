// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../libraries/ServiceNodeRewardsLib.sol";

/// @notice Holds a `ServiceNodeRewardsLib.RewardsStorage` at slot 0, as the rewards contract's storage
/// is seen by the library, so that the compiler reports the struct's storage layout for
/// test/unit-js/StorageLayoutTest.js to compare with the rewards contract's.  It is never deployed.
contract RewardsStorageLayout {
    ServiceNodeRewardsLib.RewardsStorage internal rewardsStorage;
}
