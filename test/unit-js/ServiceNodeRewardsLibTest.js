const { expect } = require("chai");
const { ethers } = require("hardhat");
const bls = require("../../scripts/bls381.js");

// verifyBN254 takes struct arguments, and the compiler leaves a library function with struct
// arguments out of the library's JSON ABI, so the rewards contract's BN254 tests exercise it
// through the contract instead.
describe("ServiceNodeRewardsLib", function () {
    let verifier;

    before(async function () {
        verifier = await (await ethers.getContractFactory("ServiceNodeRewardsLib")).deploy();
    });

    it("verifies a BLS12-381 signature under a given tag", async function () {
        const sk = bls.secretKey(1);
        const message = "0x" + "cd".repeat(100);
        const signature = bls.signatureWords(bls.sign(sk, message, bls.REWARDS_DST));
        const pubkey = bls.pubkeyWords(bls.publicKey(sk));
        const dst = ethers.toUtf8Bytes(bls.REWARDS_DST);
        expect(await verifier.verifyBLS381(pubkey, signature, dst, message)).to.equal(true);
        expect(await verifier.verifyBLS381(pubkey, signature, ethers.toUtf8Bytes(bls.EXIT_DST), message)).to.equal(false);
    });
});
