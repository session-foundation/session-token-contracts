// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../libraries/BLS12381.sol";

/// @title Exposes the internal functions of the BLS12381 library to tests.
contract BLS12381Test {
    function hashToG2(bytes calldata dst, bytes calldata message) external view returns (bytes memory) {
        return abi.encode(BLS.hashToG2(message, dst));
    }

    function isValidPubkey(bytes32[3] calldata pubkey) external view returns (bool) {
        return BLS12381.isValidPubkey(pubkey);
    }

    function add(bytes32[3] calldata a, bytes32[3] calldata b) external view returns (bytes32[3] memory) {
        return BLS12381.add(a, b);
    }

    function subtract(bytes32[3] calldata a, bytes32[3] calldata b) external view returns (bytes32[3] memory) {
        return BLS12381.subtract(a, b);
    }

    function verify(
        bytes32[3] calldata pubkey,
        bytes32[6] calldata signature,
        bytes calldata dst,
        bytes calldata message
    ) external view returns (bool) {
        return BLS12381.verify(pubkey, signature, dst, message);
    }
}
