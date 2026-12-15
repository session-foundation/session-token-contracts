// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../interfaces/IServiceNodeRewards.sol";
import "./BLS12381.sol";
import "./Pairing.sol";

/// @title Signature verification for the service node rewards contract
/// @notice Verifies the BN254 and BLS12-381 signatures that the rewards contract checks.  This is
/// an externally linked library: the rewards contract calls its two public functions, and all of
/// the hashing and pairing code they use is compiled into this library rather than into the
/// rewards contract, which would otherwise exceed the maximum contract size.
library SignatureVerifier {
    /// @notice Returns whether `signature` is a valid BN254 signature of `message` by `pubkey`,
    /// with `message` hashed to G2 under `hashToG2Tag`.  This is the check that the rewards contract
    /// applies both to a proof of possession and to an aggregate signature from the network.  A
    /// signature that is the point at infinity is not valid, and neither is any signature for a
    /// public key that is the point at infinity.
    /// @dev Reverts with "Invalid Signature" if the pairing precompile fails.
    function verifyBN254(
        BN256G1.G1Point memory pubkey,
        IServiceNodeRewards.BLSSignatureParams memory signature,
        bytes memory message,
        bytes32 hashToG2Tag
    ) public returns (bool) {
        // The pairing check holds for an infinite signature of any message by an infinite key, which
        // is the aggregate key of a contract with no nodes.
        if ((pubkey.X | pubkey.Y) == 0) return false;
        if ((signature.sigs0 | signature.sigs1 | signature.sigs2 | signature.sigs3) == 0) return false;
        BN256G2.G2Point memory messagePoint = BN256G2.hashToG2(message, hashToG2Tag);
        BN256G2.G2Point memory signaturePoint = BN256G2.G2Point(
            [signature.sigs1, signature.sigs0],
            [signature.sigs3, signature.sigs2]
        );
        return Pairing.pairing2(BN256G1.P1(), signaturePoint, BN256G1.negate(pubkey), messagePoint);
    }

    /// @notice Returns whether `signature` is a valid BLS12-381 signature of `message` by `pubkey`
    /// under the domain separation tag `dst`; see `BLS12381.verify`.
    function verifyBLS381(
        bytes32[3] memory pubkey,
        bytes32[6] calldata signature,
        bytes memory dst,
        bytes memory message
    ) public view returns (bool) {
        return BLS12381.verify(pubkey, signature, dst, message);
    }
}
