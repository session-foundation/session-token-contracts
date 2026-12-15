// Helpers for producing BN254 keys and signatures that the rewards contract accepts, so that tests
// can drive it with real BN254 activity before the switch to BLS12-381.
//
// The contract hashes a message to G2 with its own try-and-increment method, so the tests ask the
// BN256G2Test contract for the hash and sign it here.  The contract passes a G2 point to the
// pairing precompile with the imaginary part of each coordinate first, which is why X[0] and Y[0]
// are c1 below.

const { ethers } = require("hardhat");
const { bn254 } = require("@noble/curves/bn254.js");

const Fr = bn254.fields.Fr;

/** Returns a deterministic BN254 secret key for test node `index`. */
function secretKey(index) {
    return Fr.create(BigInt(ethers.keccak256(ethers.toUtf8Bytes(`bn254 test key ${index}`))));
}

/** Returns the public key of `sk` as the contract's G1Point. */
function pubkey(sk) {
    const { x, y } = bn254.G1.Point.BASE.multiply(sk).toAffine();
    return { X: x, Y: y };
}

/**
 * Returns the contract's BLSSignatureParams for the signature of `message` by the sum of
 * `secretKeys`, under the contract's hash-to-G2 tag.
 */
async function sign(bn256g2, rewards, secretKeys, message) {
    const hash = await bn256g2.hashToG2(message, await rewards.hashToG2Tag());
    const point = bn254.G2.Point.fromAffine({
        x: { c0: hash.X[1], c1: hash.X[0] },
        y: { c0: hash.Y[1], c1: hash.Y[0] },
    });
    const total = [].concat(secretKeys).reduce((sum, sk) => Fr.add(sum, sk), 0n);
    const { x, y } = point.multiply(total).toAffine();
    return { sigs0: x.c0, sigs1: x.c1, sigs2: y.c0, sigs3: y.c1 };
}

/** Returns the proof of possession that the BN254 `addBLSPublicKey` checks. */
async function proofOfPossession(bn256g2, rewards, sk, operator, ed25519Pubkey) {
    const { X, Y } = pubkey(sk);
    const message = ethers.solidityPacked(
        ["bytes32", "uint256", "uint256", "address", "uint256"],
        [await rewards.proofOfPossessionTag(), X, Y, operator, ed25519Pubkey],
    );
    return sign(bn256g2, rewards, sk, message);
}

async function rewardMessage(rewards, recipient, amount) {
    return ethers.solidityPacked(["bytes32", "address", "uint256"], [await rewards.rewardTag(), recipient, amount]);
}

/** Returns the exit or liquidation message, depending on `tag`, for the node with key `sk`. */
function removalMessage(tag, sk, timestamp) {
    const { X, Y } = pubkey(sk);
    return ethers.solidityPacked(["bytes32", "uint256", "uint256", "uint256"], [tag, X, Y, timestamp]);
}

module.exports = {
    secretKey,
    pubkey,
    sign,
    proofOfPossession,
    rewardMessage,
    removalMessage,
};
