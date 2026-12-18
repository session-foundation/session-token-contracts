// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../libraries/BN256G2.sol";

/// @title Exposes BN256G2's internal hash to G2, so that tests can produce BN254 signatures.
contract BN256G2Test {
    function hashToG2(bytes calldata message, bytes32 hashToG2Tag) external view returns (BN256G2.G2Point memory) {
        return BN256G2.hashToG2(message, hashToG2Tag);
    }
}
