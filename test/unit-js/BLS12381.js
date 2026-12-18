const { expect } = require("chai");
const { ethers } = require("hardhat");
const bls = require("../../scripts/bls381.js");

const words = bls.words;

describe("BLS12381 library", function () {
    let lib;
    // The errors of `verify` are raised by Solady's BLS library, in assembly, so only BLS's ABI
    // knows them.
    let solady;

    before(async function () {
        lib = await (await ethers.getContractFactory("BLS12381Test")).deploy();
        solady = await ethers.getContractAt("BLS", await lib.getAddress());
    });

    describe("hashToG2", function () {
        const dsts = [
            bls.REGISTRATION_DST,
            bls.REWARDS_DST,
            bls.EXIT_DST,
            bls.LIQUIDATE_DST,
            "QUUX-V01-CS02-with-BLS12381G2_XMD:SHA-256_SSWU_RO_",
        ];
        const messages = ["0x", "0x616263", "0x" + "ab".repeat(200), "0x" + "5a".repeat(1000)];
        for (const dst of dsts) {
            it(`matches noble under ${dst}`, async function () {
                for (const message of messages) {
                    const expected = bls.signatures.hash(ethers.getBytes(message), dst);
                    expect(await lib.hashToG2(ethers.toUtf8Bytes(dst), message)).to.equal(bls.paddedG2(expected));
                }
            });
        }

        it("matches the RFC 9380 test vectors", async function () {
            const rfc = require("./fixtures/rfc9380-hash-to-g2.json");
            const pad = (hex) => ethers.zeroPadValue(hex, 64).slice(2);
            for (const { msg, P } of rfc.vectors) {
                const expected = "0x" + pad(P.x.c0) + pad(P.x.c1) + pad(P.y.c0) + pad(P.y.c1);
                expect(await lib.hashToG2(ethers.toUtf8Bytes(rfc.dst), ethers.toUtf8Bytes(msg))).to.equal(expected);
            }
        });

        it("rejects a domain separation tag longer than 255 bytes", async function () {
            await expect(
                lib.hashToG2(ethers.toUtf8Bytes("x".repeat(256)), "0x"),
            ).to.be.revertedWithCustomError(lib, "DSTTooLong");
        });

        it("accepts a domain separation tag of 255 bytes", async function () {
            const dst = "x".repeat(255);
            const expected = bls.signatures.hash(ethers.getBytes("0x616263"), dst);
            expect(await lib.hashToG2(ethers.toUtf8Bytes(dst), "0x616263")).to.equal(bls.paddedG2(expected));
        });
    });

    describe("isValidPubkey", function () {
        it("accepts a key in the subgroup", async function () {
            expect(await lib.isValidPubkey(words(bls.pubkeyBytes(bls.publicKey(bls.secretKey(0)))))).to.equal(true);
        });

        it("rejects the point at infinity", async function () {
            expect(await lib.isValidPubkey(words("0x" + "00".repeat(96)))).to.equal(false);
        });

        it("rejects a coordinate that is not less than the field modulus", async function () {
            const { x, y } = bls.publicKey(bls.secretKey(0)).toAffine();
            expect(await lib.isValidPubkey(words(bls.rawPubkeyBytes(x + bls.Fp.ORDER, y)))).to.equal(false);
        });

        it("rejects a point that is not on the curve", async function () {
            const { x, y } = bls.publicKey(bls.secretKey(0)).toAffine();
            expect(await lib.isValidPubkey(words(bls.rawPubkeyBytes(x, bls.Fp.add(y, 1n))))).to.equal(false);
        });

        it("rejects a point on the curve that is outside the prime-order subgroup", async function () {
            expect(await lib.isValidPubkey(words(bls.nonSubgroupPubkey()))).to.equal(false);
        });
    });

    describe("add and subtract", function () {
        it("match noble, including sums that reach the point at infinity", async function () {
            const a = bls.publicKey(bls.secretKey(1));
            const b = bls.publicKey(bls.secretKey(2));
            const zero = words("0x" + "00".repeat(96));
            const sum = await lib.add(words(bls.pubkeyBytes(a)), words(bls.pubkeyBytes(b)));
            expect(ethers.concat(sum)).to.equal(bls.pubkeyBytes(a.add(b)));
            const difference = await lib.subtract(words(bls.pubkeyBytes(a)), words(bls.pubkeyBytes(b)));
            expect(ethers.concat(difference)).to.equal(bls.pubkeyBytes(a.subtract(b)));
            expect(ethers.concat(await lib.subtract(words(bls.pubkeyBytes(a)), words(bls.pubkeyBytes(a))))).to.equal(
                ethers.concat(zero),
            );
            expect(ethers.concat(await lib.add(zero, words(bls.pubkeyBytes(a))))).to.equal(bls.pubkeyBytes(a));
        });
    });

    describe("verify", function () {
        const message = "0x" + "42".repeat(100);
        const sk = bls.secretKey(3);
        const pubkey = words(bls.pubkeyBytes(bls.publicKey(sk)));
        const dst = ethers.toUtf8Bytes(bls.REWARDS_DST);
        const signature = bls.signatureWords(bls.sign(sk, message, bls.REWARDS_DST));

        it("accepts a valid signature", async function () {
            expect(await lib.verify(pubkey, signature, dst, message)).to.equal(true);
        });

        it("rejects a signature of another message or under another tag", async function () {
            expect(await lib.verify(pubkey, signature, dst, message + "00")).to.equal(false);
            expect(await lib.verify(pubkey, signature, ethers.toUtf8Bytes(bls.EXIT_DST), message)).to.equal(false);
        });

        it("rejects a signature by another key", async function () {
            const other = words(bls.pubkeyBytes(bls.publicKey(bls.secretKey(4))));
            expect(await lib.verify(other, signature, dst, message)).to.equal(false);
        });

        it("rejects the point at infinity as a signature or as a key", async function () {
            expect(await lib.verify(pubkey, words("0x" + "00".repeat(192)), dst, message)).to.equal(false);
            expect(await lib.verify(words("0x" + "00".repeat(96)), signature, dst, message)).to.equal(false);
        });

        it("reverts for a signature that is not a point on the curve", async function () {
            const bytes = ethers.getBytes(ethers.concat(signature));
            bytes[191] ^= 1;
            await expect(lib.verify(pubkey, words(bytes), dst, message)).to.be.revertedWithCustomError(
                solady,
                "PairingFailed",
            );
        });

        it("reverts for a signature with the Fp2 elements in precompile order", async function () {
            const { x, y } = bls.sign(sk, message, bls.REWARDS_DST).toAffine();
            const hex = (v) => v.toString(16).padStart(96, "0");
            const swapped = "0x" + hex(x.c0) + hex(x.c1) + hex(y.c0) + hex(y.c1);
            await expect(lib.verify(pubkey, words(swapped), dst, message)).to.be.revertedWithCustomError(
                solady,
                "PairingFailed",
            );
        });
    });
});
