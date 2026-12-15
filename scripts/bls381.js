// Helpers for producing BLS12-381 keys and signatures in the encodings that the contracts use: a
// public key is X || Y and a signature is X.c1 || X.c0 || Y.c1 || Y.c0, each element a 48-byte
// big-endian integer.  The contracts take a key as bytes32[3] and a signature as bytes32[6]
// holding those bytes; the *Bytes functions return the bytes as one value, as they appear in
// signed messages, and the *Words functions return them split for the contracts.

const { ethers } = require("ethers");
const { bls12_381 } = require("@noble/curves/bls12-381.js");

const G1 = bls12_381.G1.Point;
const Fr = bls12_381.fields.Fr;
const Fp = bls12_381.fields.Fp;
const signatures = bls12_381.longSignatures;

const REGISTRATION_DST = "SessionSN-Registration-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";
const REWARDS_DST = "SessionSN-Rewards-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";
const EXIT_DST = "SessionSN-Exit-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";
const LIQUIDATE_DST = "SessionSN-Liquidate-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";

const FP_HEX_LENGTH = 96;

function fpHex(value) {
    return value.toString(16).padStart(FP_HEX_LENGTH, "0");
}

/** Returns a deterministic secret key for test node `index`. */
function secretKey(index) {
    return Fr.create(BigInt(ethers.keccak256(ethers.toBeHex(BigInt(index) + 1n, 32))));
}

/** Returns a new random secret key. */
function randomSecretKey() {
    return Fr.fromBytes(bls12_381.utils.randomSecretKey());
}

function publicKey(sk) {
    return G1.BASE.multiply(sk);
}

/** Returns the 96-byte encoding of a G1 point, or of the point at infinity as 96 zero bytes. */
function pubkeyBytes(point) {
    if (point.equals(G1.ZERO)) return "0x" + "00".repeat(96);
    const { x, y } = point.toAffine();
    return "0x" + fpHex(x) + fpHex(y);
}

/** Returns the 96-byte encoding of a key from its two coordinates, which need not be on the curve. */
function rawPubkeyBytes(x, y) {
    return "0x" + fpHex(x) + fpHex(y);
}

function signatureBytes(point) {
    const { x, y } = point.toAffine();
    return "0x" + fpHex(x.c1) + fpHex(x.c0) + fpHex(y.c1) + fpHex(y.c0);
}

/** Splits an encoded key or signature into the bytes32 words that the contracts take. */
function words(encoded) {
    const bytes = ethers.getBytes(encoded);
    const result = [];
    for (let i = 0; i < bytes.length; i += 32) result.push(ethers.hexlify(bytes.slice(i, i + 32)));
    return result;
}

function pubkeyWords(point) {
    return words(pubkeyBytes(point));
}

function signatureWords(point) {
    return words(signatureBytes(point));
}

/** Returns the padded 256-byte EIP-2537 encoding of a G2 point. */
function paddedG2(point) {
    const { x, y } = point.toAffine();
    const pad = (v) => "00".repeat(16) + fpHex(v);
    return "0x" + pad(x.c0) + pad(x.c1) + pad(y.c0) + pad(y.c1);
}

/** Returns the signature of `message` (bytes-like) by the sum of `secretKeys` under `dst`. */
function sign(secretKeys, message, dst) {
    const total = [].concat(secretKeys).reduce((sum, sk) => Fr.add(sum, sk), 0n);
    return signatures.hash(ethers.getBytes(message), dst).multiply(total);
}

/** Returns the sum of the public keys of `secretKeys`. */
function aggregatePubkey(secretKeys) {
    return secretKeys.reduce((sum, sk) => sum.add(publicKey(sk)), G1.ZERO);
}

/**
 * Returns a key on the G1 curve that is not in the prime-order subgroup: the first x for which
 * x^3 + 4 is a square gives such a point, because the subgroup is a tiny fraction of the curve.
 */
function nonSubgroupPubkey() {
    for (let x = 1n; ; x++) {
        const y2 = Fp.add(Fp.mul(Fp.mul(x, x), x), 4n);
        let y;
        try {
            y = Fp.sqrt(y2);
        } catch {
            continue;
        }
        const point = G1.fromAffine({ x, y });
        if (!point.isTorsionFree()) return rawPubkeyBytes(x, y);
    }
}

module.exports = {
    G1,
    Fp,
    Fr,
    signatures,
    REGISTRATION_DST,
    REWARDS_DST,
    EXIT_DST,
    LIQUIDATE_DST,
    secretKey,
    randomSecretKey,
    publicKey,
    pubkeyBytes,
    rawPubkeyBytes,
    signatureBytes,
    words,
    pubkeyWords,
    signatureWords,
    paddedG2,
    sign,
    aggregatePubkey,
    nonSubgroupPubkey,
};
