// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "./solady/BLS.sol";

/// @title BLS12-381 signature operations
/// @notice Verifies BLS signatures over BLS12-381 with public keys in G1 and signatures in G2, using
/// the EIP-2537 precompiles through Solady's `BLS` library.  A message is hashed to G2 with the
/// RFC 9380 suite BLS12381G2_XMD:SHA-256_SSWU_RO_ under the domain separation tag that the caller
/// passes in.
///
/// A public key is 96 bytes, X || Y, held in a `bytes32[3]`, and a signature is 192 bytes,
/// X.c1 || X.c0 || Y.c1 || Y.c0, held in a `bytes32[6]`.  Each element is a 48-byte big-endian
/// integer: this is the standard (Zcash) serialization order, without padding, and all zeros is
/// the point at infinity.  `BLS.G1Point` and `BLS.G2Point` are the precompiles' form, with each
/// element padded to 64 bytes and c0 before c1; the conversions between the two forms are the
/// private `_toG1Point`, `_fromG1Point` and `_toG2Point`, and nothing else in this repository
/// uses the precompiles' form.
///
/// @dev All of these functions are internal.  `ServiceNodeRewardsLib.verifyBLS381` makes `verify`
/// available as a linked library function, so that contracts need not carry its code.
library BLS12381 {
    uint256 private constant LOW_128_BITS = 0xffffffffffffffffffffffffffffffff;

    /// The base field modulus p, split into the high 128 bits and the low 256 bits of its 48-byte
    /// encoding.
    uint256 private constant P_HIGH = 0x1a0111ea397fe69a4b1ba7b6434bacd7;
    uint256 private constant P_LOW = 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab;

    /// The negation of the G1 generator, the first point of a signature check.
    bytes32 private constant NEG_G1_X_A = bytes32(uint256(0x17f1d3a73197d7942695638c4fa9ac0f));
    bytes32 private constant NEG_G1_X_B = 0xc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb;
    bytes32 private constant NEG_G1_Y_A = bytes32(uint256(0x114d1d6855d545a8aa7d76c8cf2e21f2));
    bytes32 private constant NEG_G1_Y_B = 0x67816aef1db507c96655b9d5caac42364e6f38ba0ecb751bad54dcd6b939c2ca;

    uint256 private constant G1_POINT_LENGTH = 0x80;
    uint256 private constant G1_MSM_PAIR_LENGTH = 0xa0;

    /// @notice Returns whether `pubkey` is the point at infinity.
    function isInfinity(bytes32[3] memory pubkey) internal pure returns (bool) {
        return pubkey[0] == 0 && pubkey[1] == 0 && pubkey[2] == 0;
    }

    /// @notice Returns whether `pubkey` is a valid public key: a point in G1's prime-order subgroup
    /// other than the point at infinity, with both coordinates less than the field modulus.
    /// @dev The G1 MSM precompile rejects any input point that is not canonically encoded, not on
    /// the curve or not in the subgroup, so a one-point MSM is the cheapest complete check.  This
    /// calls the precompile itself rather than through `BLS.msm`, which reverts where this must
    /// return false.
    function isValidPubkey(bytes32[3] memory pubkey) internal view returns (bool valid) {
        if (isInfinity(pubkey)) return false;
        BLS.G1Point memory point = _toG1Point(pubkey);
        address msmPrecompile = BLS.BLS12_G1MSM;
        assembly ("memory-safe") {
            let input := mload(0x40)
            mcopy(input, point, G1_POINT_LENGTH)
            mstore(add(input, G1_POINT_LENGTH), 1)
            valid := staticcall(gas(), msmPrecompile, input, G1_MSM_PAIR_LENGTH, input, G1_POINT_LENGTH)
        }
        // The return size must be read after the call, in its own statement: a precompile that does
        // not exist succeeds with no output.
        valid = valid && _returnSize() == G1_POINT_LENGTH;
    }

    /// @notice Returns the sum of two public keys.
    /// @dev The G1 addition precompile does not check that its inputs are in the prime-order
    /// subgroup, so both inputs must be valid public keys (see `isValidPubkey`) or sums of them.
    function add(bytes32[3] memory a, bytes32[3] memory b) internal view returns (bytes32[3] memory) {
        return _fromG1Point(BLS.add(_toG1Point(a), _toG1Point(b)));
    }

    /// @notice Returns `a` minus `b`, with the same requirements on the inputs as `add`.
    function subtract(bytes32[3] memory a, bytes32[3] memory b) internal view returns (bytes32[3] memory) {
        return add(a, negate(b));
    }

    /// @notice Returns the negation of a public key, which has the same X and p - Y as its Y.
    /// @dev Y is the low 16 bytes of the second word followed by the third word.
    function negate(bytes32[3] memory pubkey) internal pure returns (bytes32[3] memory result) {
        if (isInfinity(pubkey)) return pubkey;
        uint256 yHigh = uint256(pubkey[1]) & LOW_128_BITS;
        uint256 yLow = uint256(pubkey[2]);
        uint256 negYHigh;
        uint256 negYLow;
        unchecked {
            negYLow = P_LOW - yLow;
            negYHigh = P_HIGH - yHigh - (yLow > P_LOW ? 1 : 0);
        }
        result[0] = pubkey[0];
        result[1] = bytes32((uint256(pubkey[1]) & ~LOW_128_BITS) | negYHigh);
        result[2] = bytes32(negYLow);
    }

    /// @notice Returns whether `signature` is a valid signature of `message` by `pubkey` under the
    /// domain separation tag `dst`.  A signature that is the point at infinity is not valid, and
    /// neither is any signature for a public key that is the point at infinity.  Reverts with
    /// `BLS.PairingFailed` if the signature is not a canonically encoded point in G2's prime-order
    /// subgroup, or if the public key is not a valid public key.
    /// @dev A public key for which this returns true is therefore a valid public key in the sense of
    /// `isValidPubkey`.
    function verify(
        bytes32[3] memory pubkey,
        bytes32[6] calldata signature,
        bytes memory dst,
        bytes memory message
    ) internal view returns (bool) {
        if (isInfinity(pubkey) || _isInfinity(signature)) return false;
        // The check is e(-G1, signature) * e(pubkey, H(message)) == 1.
        BLS.G1Point[] memory g1Points = new BLS.G1Point[](2);
        g1Points[0] = BLS.G1Point(NEG_G1_X_A, NEG_G1_X_B, NEG_G1_Y_A, NEG_G1_Y_B);
        g1Points[1] = _toG1Point(pubkey);
        BLS.G2Point[] memory g2Points = new BLS.G2Point[](2);
        g2Points[0] = _toG2Point(signature);
        g2Points[1] = BLS.hashToG2(message, dst);
        return BLS.pairing(g1Points, g2Points);
    }

    /// @dev Returns the precompile form of a 96-byte public key.  X spans the first word and the
    /// high half of the second; Y spans the low half of the second word and the third.
    function _toG1Point(bytes32[3] memory pubkey) private pure returns (BLS.G1Point memory) {
        uint256 w0 = uint256(pubkey[0]);
        uint256 w1 = uint256(pubkey[1]);
        return
            BLS.G1Point(bytes32(w0 >> 128), bytes32((w0 << 128) | (w1 >> 128)), bytes32(w1 & LOW_128_BITS), pubkey[2]);
    }

    /// @dev Returns the 96-byte public key of a point in precompile form.
    function _fromG1Point(BLS.G1Point memory point) private pure returns (bytes32[3] memory pubkey) {
        uint256 xA = uint256(point.x_a);
        uint256 xB = uint256(point.x_b);
        pubkey[0] = bytes32((xA << 128) | (xB >> 128));
        pubkey[1] = bytes32((xB << 128) | uint256(point.y_a));
        pubkey[2] = point.y_b;
    }

    /// @dev Returns the precompile form of a 192-byte signature.  The 48-byte elements X.c1, X.c0,
    /// Y.c1 and Y.c0 start at bytes 0, 48, 96 and 144, so X.c1 and Y.c1 start on a word boundary
    /// and X.c0 and Y.c0 start half way through one.
    function _toG2Point(bytes32[6] calldata signature) private pure returns (BLS.G2Point memory) {
        uint256 w0 = uint256(signature[0]);
        uint256 w1 = uint256(signature[1]);
        uint256 w3 = uint256(signature[3]);
        uint256 w4 = uint256(signature[4]);
        return
            BLS.G2Point({
                x_c0_a: bytes32(w1 & LOW_128_BITS),
                x_c0_b: signature[2],
                x_c1_a: bytes32(w0 >> 128),
                x_c1_b: bytes32((w0 << 128) | (w1 >> 128)),
                y_c0_a: bytes32(w4 & LOW_128_BITS),
                y_c0_b: signature[5],
                y_c1_a: bytes32(w3 >> 128),
                y_c1_b: bytes32((w3 << 128) | (w4 >> 128))
            });
    }

    function _isInfinity(bytes32[6] calldata signature) private pure returns (bool) {
        return
            signature[0] == 0 &&
            signature[1] == 0 &&
            signature[2] == 0 &&
            signature[3] == 0 &&
            signature[4] == 0 &&
            signature[5] == 0;
    }

    function _returnSize() private pure returns (uint256 size) {
        assembly ("memory-safe") {
            size := returndatasize()
        }
    }
}
