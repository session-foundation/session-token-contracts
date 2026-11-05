// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../ServiceNodeRewards.sol";

/// @notice ServiceNodeRewards with the BLS checks skipped, for unit tests
contract TestServiceNodeRewardsNoBLS is ServiceNodeRewards {
    function _validateProofOfPossession(BN256G1.G1Point memory, BLSSignatureParams memory, address, uint256) internal pure override {}

    function validateSignatureOrRevert(uint64[] memory, BLSSignatureParams memory, BN256G2.G2Point memory) internal pure override {}
}
