const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const bls = require("../../scripts/bls381.js");
const bn254 = require("./bn254.js");
const setup = require("./rewardsSetup.js");
const { upgrades } = require("hardhat");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");

// The BN254 and BLS12-381 versions of these functions, by their full signatures: most of them are
// overloads that take the same number of arguments, which ethers can only choose between by the
// full signature.
const BN254 = {
    updateRewardsBalance:
        "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])",
    addBLSPublicKey:
        "addBLSPublicKey((uint256,uint256),(uint256,uint256,uint256,uint256),(uint256,uint256,uint256,uint16),((address,address),uint256)[])",
    validateProofOfPossession:
        "validateProofOfPossession((uint256,uint256),(uint256,uint256,uint256,uint256),address,uint256)",
    exit: "exitBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])",
    liquidate:
        "liquidateBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])",
};
const BLS381 = {
    updateRewardsBalances: "updateRewardsBalances(address,bytes,bytes32[6],uint64[])",
    addBLSPublicKey:
        "addBLSPublicKeySESH(bytes32[3],bytes32[6],(uint256,uint256,uint256,uint16),((address,address),uint256)[])",
    validateProofOfPossession: "validateProofOfPossession(bytes32[3],bytes32[6],address,uint256)",
    exit: "exitBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])",
    liquidate: "liquidateBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])",
};

const ZERO_PUBKEY = bls.words("0x" + "00".repeat(96));
const ZERO_SIGNATURE = bls.words("0x" + "00".repeat(192));
const MINIMUM_EXIT_AGE = 2 * 60 * 60;
const SIGNATURE_EXPIRY = 10 * 60;
const EXIT_WAIT_TIME = 30 * 24 * 60 * 60;

/** Converts an ethers Result, which chai does not compare deeply with arrays, to plain arrays. */
function plain(value) {
    return Array.isArray(value) ? [...value].map(plain) : value;
}

/** Returns the arguments of the only `name` event that `contract` emitted in `tx`, as plain arrays. */
async function eventArgs(tx, contract, name) {
    const receipt = await (await tx).wait();
    const events = receipt.logs
        .map((log) => contract.interface.parseLog(log))
        .filter((event) => event && event.name === name);
    expect(events).to.have.length(1);
    return plain(events[0].args);
}

/** Returns the names and arguments, as plain arrays, of the V2 removal events that `contract` emitted in `tx`, in order. */
async function removalEvents(tx, contract) {
    const receipt = await (await tx).wait();
    return receipt.logs
        .map((log) => contract.interface.parseLog(log))
        .filter((event) => event && ["ServiceNodeLiquidatedV2", "ServiceNodeExitV2"].includes(event.name))
        .map((event) => [event.name, plain(event.args)]);
}

function pubkeyOf(node) {
    return bls.publicKey(node.bls381Sk);
}

function pubkeyWordsOf(node) {
    return bls.pubkeyWords(pubkeyOf(node));
}

describe("ServiceNodeRewards BLS12-381", function () {
    let owner, other, recipient;
    let token, pool, rewards, bn256g2;
    let chainId, rewardsAddress;

    // The balances list of a claim of `amount` SESH
    function balancesOf(amount) {
        return ethers.solidityPacked(["address", "uint256"], [token.target, amount]);
    }

    async function rewardMessage(to, amount) {
        return ethers.solidityPacked(["uint256", "address", "address", "bytes"], [chainId, rewardsAddress, to, balancesOf(amount)]);
    }

    function removalMessage(ed25519, timestamp) {
        return ethers.solidityPacked(
            ["uint256", "address", "uint256", "uint256"],
            [chainId, rewardsAddress, ed25519, timestamp],
        );
    }

    function popMessage(pubkey, operator, ed25519, chain = chainId, contract = rewardsAddress) {
        return ethers.solidityPacked(
            ["uint256", "address", "bytes", "address", "uint256"],
            [chain, contract, bls.pubkeyBytes(pubkey), operator, ed25519],
        );
    }

    /** Returns the BLS12-381 signature of `message` under `dst` by every node of `nodes` that is not in `nonSigners`. */
    function networkSignature(nodes, nonSigners, message, dst) {
        const skipped = new Set(nonSigners.map((node) => node.index));
        const signers = nodes.filter((node) => !skipped.has(node.index)).map((node) => node.bls381Sk);
        return bls.signatureWords(bls.sign(signers, message, dst));
    }

    beforeEach(async function () {
        [owner, other, recipient] = await ethers.getSigners();
        ({ token, rewards, foundationPool: pool } = await setup.deployRewards());
        bn256g2 = await setup.bn254Hasher();
        chainId = (await ethers.provider.getNetwork()).chainId;
        rewardsAddress = await rewards.getAddress();
    });

    describe("before activation", function () {
        let nodes;

        beforeEach(async function () {
            ({ token, rewards, foundationPool: pool, nodes } = await setup.deploySeededRewards([0, 1, 2, 3, 4]));
            rewardsAddress = await rewards.getAddress();
            await (await rewards.start()).wait();
        });

        it("starts in BN254 mode with no BLS12-381 keys", async function () {
            expect(await rewards.bls381Active()).to.equal(false);
            expect(await rewards.bls381KeyCount()).to.equal(0);
            expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(ZERO_PUBKEY);
            expect([...(await rewards.bls381Pubkey(nodes[0].id))]).to.deep.equal(ZERO_PUBKEY);
        });

        it("rejects the BLS12-381 entry points", async function () {
            const sig = ZERO_SIGNATURE;
            await expect(rewards[BLS381.updateRewardsBalances](recipient.address, balancesOf(1), sig, []))
                .to.be.revertedWithCustomError(rewards, "BLS381ModeNotActive");
            await expect(rewards[BLS381.addBLSPublicKey](pubkeyWordsOf(nodes[0]), sig, [1, 2, 3, 0], []))
                .to.be.revertedWithCustomError(rewards, "BLS381ModeNotActive");
            await expect(rewards[BLS381.validateProofOfPossession](pubkeyWordsOf(nodes[0]), sig, owner.address, 1))
                .to.be.revertedWithCustomError(rewards, "BLS381ModeNotActive");
            await expect(rewards[BLS381.exit](nodes[0].ed25519, 0, sig, []))
                .to.be.revertedWithCustomError(rewards, "BLS381ModeNotActive");
            await expect(rewards[BLS381.liquidate](nodes[0].ed25519, 0, sig, []))
                .to.be.revertedWithCustomError(rewards, "BLS381ModeNotActive");
        });

        describe("loadBLS381Pubkeys", function () {
            const load = (signer, eds, keys) => rewards.connect(signer).loadBLS381Pubkeys(eds, keys);

            it("requires the owner", async function () {
                await (await rewards.pause()).wait();
                await expect(load(other, [nodes[0].ed25519], [pubkeyWordsOf(nodes[0])]))
                    .to.be.revertedWithCustomError(rewards, "OwnableUnauthorizedAccount");
            });

            it("requires the contract to be paused", async function () {
                await expect(load(owner, [nodes[0].ed25519], [pubkeyWordsOf(nodes[0])]))
                    .to.be.revertedWithCustomError(rewards, "ExpectedPause");
            });

            it("cannot change a key after activation", async function () {
                await setup.switchToBLS381(rewards, nodes);
                await (await rewards.pause()).wait();
                await expect(load(owner, [nodes[0].ed25519], [pubkeyWordsOf(nodes[1])]))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyMismatch")
                    .withArgs(nodes[0].ed25519);
            });

            describe("while paused", function () {
                beforeEach(async function () {
                    await (await rewards.pause()).wait();
                });

                it("rejects an unknown Ed25519 public key", async function () {
                    await expect(load(owner, [12345], [pubkeyWordsOf(nodes[0])]))
                        .to.be.revertedWithCustomError(rewards, "Ed25519PubkeyNotFound")
                        .withArgs(12345);
                });

                it("rejects mismatched lengths", async function () {
                    await expect(load(owner, [nodes[0].ed25519, nodes[1].ed25519], [pubkeyWordsOf(nodes[0])]))
                        .to.be.revertedWithCustomError(rewards, "BLS381PubkeysLengthMismatch")
                        .withArgs(2, 1);
                });

                const { x, y } = bls.publicKey(bls.secretKey(100)).toAffine();
                const invalidKeys = {
                    "a coordinate not less than the field modulus": bls.rawPubkeyBytes(x + bls.Fp.ORDER, y),
                    "a point that is not on the curve": bls.rawPubkeyBytes(x, bls.Fp.add(y, 1n)),
                    "the point at infinity": "0x" + "00".repeat(96),
                    "a point on the curve outside the prime-order subgroup": bls.nonSubgroupPubkey(),
                };
                for (const [description, key] of Object.entries(invalidKeys)) {
                    it(`rejects ${description}`, async function () {
                        await expect(load(owner, [nodes[1].ed25519], [bls.words(key)]))
                            .to.be.revertedWithCustomError(rewards, "InvalidBLS381Pubkey")
                            .withArgs(nodes[1].ed25519);
                    });
                }

                it("loads keys, maintains the aggregate and count, and emits the call's pairs", async function () {
                    const eds = [nodes[0].ed25519, nodes[2].ed25519];
                    const keys = [pubkeyWordsOf(nodes[0]), pubkeyWordsOf(nodes[2])];
                    const tx = load(owner, eds, keys);
                    expect(await eventArgs(tx, rewards, "BLS381PubkeysLoaded")).to.deep.equal([eds, keys]);
                    expect(await rewards.bls381KeyCount()).to.equal(2);
                    expect([...(await rewards.bls381Pubkey(nodes[0].id))]).to.deep.equal(keys[0]);
                    expect([...(await rewards.bls381Pubkey(nodes[1].id))]).to.deep.equal(ZERO_PUBKEY);
                    expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(
                        bls.pubkeyWords(pubkeyOf(nodes[0]).add(pubkeyOf(nodes[2]))),
                    );
                });

                it("replaces a node's key", async function () {
                    await (await load(owner, [nodes[0].ed25519], [pubkeyWordsOf(nodes[0])])).wait();
                    const replacement = bls.publicKey(bls.secretKey(200));
                    await (await load(owner, [nodes[0].ed25519], [bls.pubkeyWords(replacement)])).wait();
                    expect(await rewards.bls381KeyCount()).to.equal(1);
                    expect([...(await rewards.bls381Pubkey(nodes[0].id))]).to.deep.equal(bls.pubkeyWords(replacement));
                    expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(bls.pubkeyWords(replacement));
                });

                it("accepts and emits an identical reload without changing anything", async function () {
                    const eds = [nodes[0].ed25519, nodes[1].ed25519];
                    const keys = [pubkeyWordsOf(nodes[0]), pubkeyWordsOf(nodes[1])];
                    await (await load(owner, eds, keys)).wait();
                    const aggregate = await rewards.bls381AggregatePubkey();
                    const tx = load(owner, [nodes[1].ed25519], [keys[1]]);
                    expect(await eventArgs(tx, rewards, "BLS381PubkeysLoaded")).to.deep.equal([
                        [nodes[1].ed25519],
                        [keys[1]],
                    ]);
                    expect(await rewards.bls381KeyCount()).to.equal(2);
                    expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(aggregate);
                    expect([...(await rewards.bls381Pubkey(nodes[1].id))]).to.deep.equal(keys[1]);
                });

                it("applies duplicate entries in one call in order", async function () {
                    const replacement = bls.publicKey(bls.secretKey(300));
                    const eds = [nodes[3].ed25519, nodes[3].ed25519];
                    const keys = [pubkeyWordsOf(nodes[3]), bls.pubkeyWords(replacement)];
                    expect(await eventArgs(load(owner, eds, keys), rewards, "BLS381PubkeysLoaded")).to.deep.equal([
                        eds,
                        keys,
                    ]);
                    expect(await rewards.bls381KeyCount()).to.equal(1);
                    expect([...(await rewards.bls381Pubkey(nodes[3].id))]).to.deep.equal(bls.pubkeyWords(replacement));
                    expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(bls.pubkeyWords(replacement));
                });

                it("leaves the BLS12-381 aggregate and count alone when rederiving in BN254 mode", async function () {
                    await setup.loadKeys(rewards, nodes.slice(0, 3));
                    const aggregate = await rewards.bls381AggregatePubkey();
                    const bn254Aggregate = await rewards.aggregatePubkey();
                    await (await rewards.rederiveTotalNodesAndAggregatePubkey()).wait();
                    expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(aggregate);
                    expect(await rewards.bls381KeyCount()).to.equal(3);
                    expect(await rewards.aggregatePubkey()).to.deep.equal(bn254Aggregate);
                    expect(await rewards.totalNodes()).to.equal(5);
                });
            });
        });

        describe("activateBLS381", function () {
            it("requires the owner", async function () {
                await (await rewards.pause()).wait();
                await setup.loadKeys(rewards, nodes);
                await expect(rewards.connect(other).activateBLS381())
                    .to.be.revertedWithCustomError(rewards, "OwnableUnauthorizedAccount");
            });

            it("requires the contract to be paused", async function () {
                await (await rewards.pause()).wait();
                await setup.loadKeys(rewards, nodes);
                await (await rewards.unpause()).wait();
                await expect(rewards.activateBLS381()).to.be.revertedWithCustomError(rewards, "ExpectedPause");
            });

            it("requires every node to have a key", async function () {
                await (await rewards.pause()).wait();
                await setup.loadKeys(rewards, nodes.slice(0, 4));
                await expect(rewards.activateBLS381())
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeysMissing")
                    .withArgs(4, 5);
            });

            it("switches once and emits the node count", async function () {
                await (await rewards.pause()).wait();
                await setup.loadKeys(rewards, nodes);
                await expect(rewards.activateBLS381()).to.emit(rewards, "BLS381Activated").withArgs(5);
                expect(await rewards.bls381Active()).to.equal(true);
                await expect(rewards.activateBLS381()).to.emit(rewards, "BLS381Activated").withArgs(5);
                expect(await rewards.bls381Active()).to.equal(true);
            });
        });

        it("keeps the loaded keys correct as nodes join and leave between load sessions", async function () {
            await (await rewards.pause()).wait();
            await setup.loadKeys(rewards, nodes);
            await (await rewards.unpause()).wait();

            // Node 4 leaves after the wait time.
            await (await rewards.initiateExitBLSPublicKey(nodes[4].id)).wait();
            await time.increase(EXIT_WAIT_TIME);
            await (await rewards.exitBLSPublicKeyAfterWaitTime(nodes[4].id)).wait();
            expect(await rewards.bls381KeyCount()).to.equal(4);
            expect([...(await rewards.bls381Pubkey(nodes[4].id))]).to.deep.equal(ZERO_PUBKEY);
            const remaining = nodes.slice(0, 4);
            expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(
                bls.pubkeyWords(bls.aggregatePubkey(remaining.map((node) => node.bls381Sk))),
            );

            // Node 5 joins with a BN254 registration, so it has no BLS12-381 key.
            const joiner = setup.testNode(5);
            await (await token.approve(rewardsAddress, setup.STAKING_REQUIREMENT)).wait();
            const pop = await bn254.proofOfPossession(bn256g2, rewards, joiner.bn254Sk, owner.address, joiner.ed25519);
            await (
                await rewards[BN254.addBLSPublicKey](bn254.pubkey(joiner.bn254Sk), pop, [joiner.ed25519, 0, 0, 0], [])
            ).wait();
            joiner.id = await rewards.ed25519ToServiceNodeID(joiner.ed25519);
            expect(await rewards.totalNodes()).to.equal(5);
            expect(await rewards.bls381KeyCount()).to.equal(4);

            await (await rewards.pause()).wait();
            await expect(rewards.activateBLS381())
                .to.be.revertedWithCustomError(rewards, "BLS381PubkeysMissing")
                .withArgs(4, 5);
            await setup.loadKeys(rewards, [joiner]);
            await expect(rewards.activateBLS381()).to.emit(rewards, "BLS381Activated").withArgs(5);
            expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(
                bls.pubkeyWords(bls.aggregatePubkey([...remaining, joiner].map((node) => node.bls381Sk))),
            );
        });

        it("measures activation gas at very different node counts", async function () {
            await (await rewards.pause()).wait();
            await setup.loadKeys(rewards, nodes);
            const small = await rewards.activateBLS381.estimateGas();

            const large = await setup.deploySeededRewards([...Array(300).keys()]);
            const many = large.nodes;
            await (await large.rewards.pause()).wait();
            await setup.loadKeys(large.rewards, many);
            const big = await large.rewards.activateBLS381.estimateGas();
            console.log(`        activateBLS381 gas: ${small} with 5 nodes, ${big} with 300 nodes`);
            expect(big).to.equal(small);
        });
    });

    describe("after activation", function () {
        // 33 nodes give a non-signer threshold of 11, so that 10 non-signers are allowed.
        const NODE_COUNT = 33;
        const THRESHOLD = 11;
        let nodes;

        beforeEach(async function () {
            ({ token, rewards, foundationPool: pool, nodes } = await setup.deploySeededRewards([...Array(NODE_COUNT).keys()]));
            rewardsAddress = await rewards.getAddress();
            await (await rewards.start()).wait();
            await setup.switchToBLS381(rewards, nodes);
            // The contract counts the seeded stakes as held, and claims only pay out what it holds
            // beyond them, so it is given the seeded stakes and ten stakes more.
            await (await token.transfer(rewardsAddress, BigInt(NODE_COUNT + 10) * setup.STAKING_REQUIREMENT)).wait();
        });

        it("rejects every BN254 entry point and view", async function () {
            const node = nodes[0];
            const g1 = bn254.pubkey(node.bn254Sk);
            const sig = { sigs0: 1, sigs1: 2, sigs2: 3, sigs3: 4 };
            const calls = [
                () => rewards[BN254.updateRewardsBalance](recipient.address, 1, sig, []),
                () => rewards[BN254.addBLSPublicKey](g1, sig, [123, 0, 0, 0], []),
                () => rewards[BN254.validateProofOfPossession](g1, sig, owner.address, 123),
                () => rewards[BN254.exit](g1, 0, sig, []),
                () => rewards[BN254.liquidate](g1, 0, sig, []),
                () => rewards.aggregatePubkey(),
                () => rewards.allServiceNodeIDs(),
            ];
            for (const call of calls) await expect(call()).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
        });

        describe("repeating the switch's events", function () {
            // Returns everything that a repeated event must leave unchanged.
            async function keyState() {
                const [ids, eds, keys] = await rewards.allServiceNodeIDsV2();
                return {
                    aggregate: [...(await rewards.bls381AggregatePubkey())],
                    count: await rewards.bls381KeyCount(),
                    nodes: [[...ids], [...eds], [...keys].map((key) => [...key])],
                };
            }

            // Registers a node after the switch, so that its key comes from NewServiceNodeV3.
            async function registerJoiner(index) {
                const joiner = setup.testNode(index);
                await (await token.approve(rewardsAddress, setup.STAKING_REQUIREMENT)).wait();
                const pubkey = pubkeyOf(joiner);
                const popSig = bls.signatureWords(
                    bls.sign(joiner.bls381Sk, popMessage(pubkey, owner.address, joiner.ed25519), bls.REGISTRATION_DST),
                );
                await expect(
                    rewards[BLS381.addBLSPublicKey](bls.pubkeyWords(pubkey), popSig, [joiner.ed25519, 0, 0, 0], []),
                ).to.emit(rewards, "NewServiceNodeV3");
                joiner.id = await rewards.ed25519ToServiceNodeID(joiner.ed25519);
                return joiner;
            }

            let joiner;

            beforeEach(async function () {
                joiner = await registerJoiner(80);
                await (await rewards.pause()).wait();
            });

            it("re-emits identical keys and changes nothing", async function () {
                const before = await keyState();
                for (const group of [[nodes[3]], [nodes[0], joiner, nodes[7]]]) {
                    const eds = group.map((node) => node.ed25519);
                    const keys = group.map(pubkeyWordsOf);
                    expect(await eventArgs(rewards.loadBLS381Pubkeys(eds, keys), rewards, "BLS381PubkeysLoaded")).to.deep.equal([
                        eds,
                        keys,
                    ]);
                    expect(await keyState()).to.deep.equal(before);
                    for (const node of group) expect([...(await rewards.bls381Pubkey(node.id))]).to.deep.equal(pubkeyWordsOf(node));
                }
            });

            it("rejects a whole call in which any key differs", async function () {
                const before = await keyState();
                const otherKey = bls.pubkeyWords(bls.publicKey(bls.secretKey(999)));
                const cases = [
                    [[nodes[2]], [otherKey]],
                    [[nodes[2]], [pubkeyWordsOf(nodes[3])]],
                    [[nodes[0], joiner, nodes[2]], [pubkeyWordsOf(nodes[0]), otherKey, pubkeyWordsOf(nodes[2])]],
                ];
                for (const [group, keys] of cases) {
                    const differing = group.find((node, i) => keys[i].join() !== pubkeyWordsOf(node).join());
                    const tx = rewards.loadBLS381Pubkeys(group.map((node) => node.ed25519), keys);
                    await expect(tx).to.be.revertedWithCustomError(rewards, "BLS381PubkeyMismatch").withArgs(differing.ed25519);
                    expect(await keyState()).to.deep.equal(before);
                }
            });

            it("keeps the other checks of loadBLS381Pubkeys", async function () {
                const key = pubkeyWordsOf(nodes[1]);
                await expect(rewards.loadBLS381Pubkeys([12345], [key]))
                    .to.be.revertedWithCustomError(rewards, "Ed25519PubkeyNotFound")
                    .withArgs(12345);
                await expect(rewards.loadBLS381Pubkeys([nodes[1].ed25519, nodes[2].ed25519], [key]))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeysLengthMismatch")
                    .withArgs(2, 1);
                await expect(rewards.connect(other).loadBLS381Pubkeys([nodes[1].ed25519], [key]))
                    .to.be.revertedWithCustomError(rewards, "OwnableUnauthorizedAccount");
                await (await rewards.unpause()).wait();
                await expect(rewards.loadBLS381Pubkeys([nodes[1].ed25519], [key]))
                    .to.be.revertedWithCustomError(rewards, "ExpectedPause");
            });

            it("re-emits the switch with the current node count and changes nothing", async function () {
                await (await rewards.unpause()).wait();
                await (await rewards.initiateExitBLSPublicKey(nodes[4].id)).wait();
                await time.increase(EXIT_WAIT_TIME);
                await (await rewards.exitBLSPublicKeyAfterWaitTime(nodes[4].id)).wait();
                await registerJoiner(81);
                await (await rewards.pause()).wait();

                const before = await keyState();
                const total = await rewards.totalNodes();
                expect(total).to.equal(BigInt(NODE_COUNT + 1));
                await expect(rewards.activateBLS381()).to.emit(rewards, "BLS381Activated").withArgs(total);
                expect(await rewards.bls381Active()).to.equal(true);
                expect(await rewards.totalNodes()).to.equal(total);
                expect(await keyState()).to.deep.equal(before);

                await expect(rewards.connect(other).activateBLS381()).to.be.revertedWithCustomError(
                    rewards,
                    "OwnableUnauthorizedAccount",
                );
                await (await rewards.unpause()).wait();
                await expect(rewards.activateBLS381()).to.be.revertedWithCustomError(rewards, "ExpectedPause");
            });

            it("still verifies signatures after the events are repeated", async function () {
                const everyone = [...nodes, joiner];
                await (await rewards.loadBLS381Pubkeys(everyone.map((n) => n.ed25519), everyone.map(pubkeyWordsOf))).wait();
                await (await rewards.activateBLS381()).wait();
                await (await rewards.unpause()).wait();
                const amount = 777n;
                const signature = networkSignature(everyone, [], await rewardMessage(recipient.address, amount), bls.REWARDS_DST);
                await expect(rewards[BLS381.updateRewardsBalances](recipient.address, balancesOf(amount), signature, []))
                    .to.emit(rewards, "RewardsBalanceUpdated")
                    .withArgs(recipient.address, token.target, amount, 0);
            });
        });

        it("returns every node's keys from allServiceNodeIDsV2", async function () {
            const [ids, eds, keys] = await rewards.allServiceNodeIDsV2();
            expect(ids).to.deep.equal(nodes.map((node) => node.id));
            expect(eds).to.deep.equal(nodes.map((node) => node.ed25519));
            expect(keys).to.deep.equal(nodes.map(pubkeyWordsOf));
        });

        describe("registration", function () {
            const joiner = setup.testNode(50);

            beforeEach(async function () {
                await (await token.approve(rewardsAddress, setup.STAKING_REQUIREMENT)).wait();
            });

            function register(signer, pubkey, popSig, ed25519 = joiner.ed25519, contributors = []) {
                return rewards
                    .connect(signer)
                    [BLS381.addBLSPublicKey](bls.pubkeyWords(pubkey), popSig, [ed25519, 7, 8, 0], contributors);
            }

            function pop(sk, message) {
                return bls.signatureWords(bls.sign(sk, message, bls.REGISTRATION_DST));
            }

            it("adds a solo node with a valid proof of possession", async function () {
                const pubkey = pubkeyOf(joiner);
                const popSig = pop(joiner.bls381Sk, popMessage(pubkey, owner.address, joiner.ed25519));
                const args = await eventArgs(register(owner, pubkey, popSig), rewards, "NewServiceNodeV3");
                const id = await rewards.ed25519ToServiceNodeID(joiner.ed25519);
                expect(args).to.deep.equal([
                    id,
                    owner.address,
                    token.target,
                    bls.pubkeyWords(pubkey),
                    [joiner.ed25519, 7n, 8n, 0n],
                    [[[owner.address, owner.address], setup.STAKING_REQUIREMENT]],
                ]);
                expect([...(await rewards.bls381Pubkey(id))]).to.deep.equal(bls.pubkeyWords(pubkey));
                expect(await rewards.bls381KeyCount()).to.equal(NODE_COUNT + 1);
                expect(await rewards.totalNodes()).to.equal(NODE_COUNT + 1);
                expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(
                    bls.pubkeyWords(bls.aggregatePubkey([...nodes, joiner].map((node) => node.bls381Sk))),
                );
                const sn = await rewards.serviceNodes(id);
                expect(sn.blsPubkey.X).to.equal(0);
                expect(sn.blsPubkey.Y).to.equal(0);
                expect(sn.operator).to.equal(owner.address);
                await expect(
                    rewards[BLS381.validateProofOfPossession](bls.pubkeyWords(pubkey), popSig, owner.address, joiner.ed25519),
                ).to.not.be.reverted;
            });

            it("binds the proof of possession to the first contributor of a multi-contributor node", async function () {
                const pubkey = pubkeyOf(joiner);
                const operator = other.address;
                const popSig = pop(joiner.bls381Sk, popMessage(pubkey, operator, joiner.ed25519));
                const stakes = [
                    [[operator, operator], setup.STAKING_REQUIREMENT / 4n],
                    [[owner.address, owner.address], setup.STAKING_REQUIREMENT - setup.STAKING_REQUIREMENT / 4n],
                ];
                await expect(register(owner, pubkey, popSig, joiner.ed25519, stakes)).to.emit(rewards, "NewServiceNodeV3");
                const sn = await rewards.serviceNodes(await rewards.ed25519ToServiceNodeID(joiner.ed25519));
                expect(sn.operator).to.equal(operator);
            });

            const rejections = {
                "a signature by another key": () => [
                    pubkeyOf(joiner),
                    pop(bls.secretKey(999), popMessage(pubkeyOf(joiner), owner.address, joiner.ed25519)),
                ],
                "the wrong operator": () => [
                    pubkeyOf(joiner),
                    pop(joiner.bls381Sk, popMessage(pubkeyOf(joiner), other.address, joiner.ed25519)),
                ],
                "the wrong Ed25519 public key": () => [
                    pubkeyOf(joiner),
                    pop(joiner.bls381Sk, popMessage(pubkeyOf(joiner), owner.address, joiner.ed25519 + 1n)),
                ],
                "another chain ID": () => [
                    pubkeyOf(joiner),
                    pop(joiner.bls381Sk, popMessage(pubkeyOf(joiner), owner.address, joiner.ed25519, chainId + 1n)),
                ],
                "another contract address": () => [
                    pubkeyOf(joiner),
                    pop(
                        joiner.bls381Sk,
                        popMessage(pubkeyOf(joiner), owner.address, joiner.ed25519, chainId, other.address),
                    ),
                ],
                "another tag": () => [
                    pubkeyOf(joiner),
                    bls.signatureWords(
                        bls.sign(joiner.bls381Sk, popMessage(pubkeyOf(joiner), owner.address, joiner.ed25519), bls.REWARDS_DST),
                    ),
                ],
                "the point at infinity as the signature": () => [pubkeyOf(joiner), ZERO_SIGNATURE],
            };
            for (const [description, make] of Object.entries(rejections)) {
                it(`rejects a proof of possession with ${description}`, async function () {
                    const [pubkey, popSig] = make();
                    await expect(register(owner, pubkey, popSig)).to.be.revertedWithCustomError(
                        rewards,
                        "InvalidBLS381ProofOfPossession",
                    );
                });
            }

            it("rejects a duplicate Ed25519 public key", async function () {
                const pubkey = pubkeyOf(joiner);
                const popSig = pop(joiner.bls381Sk, popMessage(pubkey, owner.address, nodes[0].ed25519));
                await expect(register(owner, pubkey, popSig, nodes[0].ed25519))
                    .to.be.revertedWithCustomError(rewards, "Ed25519PubkeyAlreadyExists")
                    .withArgs(nodes[0].id);
            });
        });

        describe("rewards", function () {
            const amount = 1_000_000n;

            async function update(nonSigners, ids = nonSigners.map((node) => node.id)) {
                const signature = networkSignature(nodes, nonSigners, await rewardMessage(recipient.address, amount), bls.REWARDS_DST);
                return rewards[BLS381.updateRewardsBalances](recipient.address, balancesOf(amount), signature, ids);
            }

            for (const count of [0, 1, 10]) {
                it(`updates a balance with ${count} non-signers`, async function () {
                    const tx = await update(nodes.slice(0, count));
                    await expect(tx).to.emit(rewards, "RewardsBalanceUpdated").withArgs(recipient.address, token.target, amount, 0);
                    expect((await rewards.recipients(recipient.address)).rewards).to.equal(amount);
                });
            }

            it("allows exactly the threshold number of non-signers and no more", async function () {
                expect(await rewards.blsNonSignerThreshold()).to.equal(THRESHOLD);
                await expect(update(nodes.slice(0, THRESHOLD + 1)))
                    .to.be.revertedWithCustomError(rewards, "InsufficientBLSSignatures")
                    .withArgs(NODE_COUNT - THRESHOLD - 1, NODE_COUNT - THRESHOLD);
                await expect(update(nodes.slice(0, THRESHOLD))).to.emit(rewards, "RewardsBalanceUpdated");
            });

            it("counts no signers when more non-signers are listed than there are nodes", async function () {
                const ids = [...Array(NODE_COUNT + 1).keys()].map((i) => i + 1);
                const signature = networkSignature(nodes, [], await rewardMessage(recipient.address, amount), bls.REWARDS_DST);
                await expect(rewards[BLS381.updateRewardsBalances](recipient.address, balancesOf(amount), signature, ids))
                    .to.be.revertedWithCustomError(rewards, "InsufficientBLSSignatures")
                    .withArgs(0, NODE_COUNT - THRESHOLD);
            });

            it("rejects a non-signer listed twice", async function () {
                const nonSigners = [nodes[0]];
                await expect(update(nonSigners, [nodes[0].id, nodes[0].id])).to.be.revertedWithCustomError(
                    rewards,
                    "InvalidBLS381Signature",
                );
            });

            it("rejects a signature with a signer missing from the non-signer list", async function () {
                await expect(update([nodes[0]], [])).to.be.revertedWithCustomError(rewards, "InvalidBLS381Signature");
            });

            it("rejects a signature of another amount", async function () {
                const signature = networkSignature(nodes, [], await rewardMessage(recipient.address, amount + 1n), bls.REWARDS_DST);
                await expect(rewards[BLS381.updateRewardsBalances](recipient.address, balancesOf(amount), signature, []))
                    .to.be.revertedWithCustomError(rewards, "InvalidBLS381Signature");
            });

            it("lets the recipient claim an updated balance", async function () {
                await (await update([])).wait();
                await expect(rewards.connect(recipient)["claimRewards()"]())
                    .to.emit(rewards, "RewardsClaimed")
                    .withArgs(recipient.address, token.target, amount);
            });
        });

        describe("exit and liquidation", function () {
            let target;

            beforeEach(async function () {
                target = nodes[5];
                await time.increase(MINIMUM_EXIT_AGE);
            });

            async function signRemoval(dst, ed25519, timestamp, nonSigners = []) {
                return networkSignature(nodes, nonSigners, removalMessage(ed25519, timestamp), dst);
            }

            it("exits a node by its Ed25519 public key", async function () {
                const timestamp = await time.latest();
                const signature = await signRemoval(bls.EXIT_DST, target.ed25519, timestamp, [nodes[0]]);
                const key = [...(await rewards.bls381Pubkey(target.id))];
                expect(key).to.deep.equal(pubkeyWordsOf(target));
                const tx = rewards[BLS381.exit](target.ed25519, timestamp, signature, [nodes[0].id]);
                expect(await eventArgs(tx, rewards, "ServiceNodeExitV2")).to.deep.equal([
                    target.id,
                    owner.address,
                    setup.STAKING_REQUIREMENT,
                    target.ed25519,
                    key,
                ]);
                expect(await rewards.totalNodes()).to.equal(NODE_COUNT - 1);
                expect(await rewards.bls381KeyCount()).to.equal(NODE_COUNT - 1);
                expect([...(await rewards.bls381Pubkey(target.id))]).to.deep.equal(ZERO_PUBKEY);
                expect(await rewards.ed25519ToServiceNodeID(target.ed25519)).to.equal(0);
                expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(
                    bls.pubkeyWords(bls.aggregatePubkey(nodes.filter((n) => n !== target).map((n) => n.bls381Sk))),
                );
            });

            it("rejects an exit signed under the liquidation tag", async function () {
                const timestamp = await time.latest();
                const signature = await signRemoval(bls.LIQUIDATE_DST, target.ed25519, timestamp);
                await expect(rewards[BLS381.exit](target.ed25519, timestamp, signature, []))
                    .to.be.revertedWithCustomError(rewards, "InvalidBLS381Signature");
            });

            it("rejects an expired signature", async function () {
                const timestamp = await time.latest();
                const signature = await signRemoval(bls.EXIT_DST, target.ed25519, timestamp);
                await time.increase(SIGNATURE_EXPIRY + 1);
                await expect(rewards[BLS381.exit](target.ed25519, timestamp, signature, []))
                    .to.be.revertedWithCustomError(rewards, "SignatureExpired");
            });

            it("rejects an unknown Ed25519 public key", async function () {
                const timestamp = await time.latest();
                const signature = await signRemoval(bls.EXIT_DST, 777n, timestamp);
                await expect(rewards[BLS381.exit](777n, timestamp, signature, []))
                    .to.be.revertedWithCustomError(rewards, "Ed25519PubkeyNotFound")
                    .withArgs(777n);
            });

            it("liquidates a node by its Ed25519 public key and pays the liquidator and pool", async function () {
                const timestamp = await time.latest();
                const signature = await signRemoval(bls.LIQUIDATE_DST, target.ed25519, timestamp);
                const ratioSum = BigInt(setup.LIQUIDATOR_RATIO + setup.POOL_RATIO + setup.RECIPIENT_RATIO);
                const liquidatorAmount = (setup.STAKING_REQUIREMENT * BigInt(setup.LIQUIDATOR_RATIO)) / ratioSum;
                const poolAmount = (setup.STAKING_REQUIREMENT * BigInt(setup.POOL_RATIO) - 1n) / ratioSum + 1n;
                const key = [...(await rewards.bls381Pubkey(target.id))];
                expect(key).to.deep.equal(pubkeyWordsOf(target));
                const tx = rewards.connect(recipient)[BLS381.liquidate](target.ed25519, timestamp, signature, []);
                await expect(tx).to.changeTokenBalances(token, [recipient, pool], [liquidatorAmount, poolAmount]);
                const events = await removalEvents(tx, rewards);
                expect(events).to.deep.equal([
                    ["ServiceNodeLiquidatedV2", [target.id, recipient.address, target.ed25519, key]],
                    [
                        "ServiceNodeExitV2",
                        [
                            target.id,
                            recipient.address,
                            setup.STAKING_REQUIREMENT - liquidatorAmount - poolAmount,
                            target.ed25519,
                            key,
                        ],
                    ],
                ]);
            });

            it("rejects a removal too soon after registration", async function () {
                const joiner = setup.testNode(60);
                await (await token.approve(rewardsAddress, setup.STAKING_REQUIREMENT)).wait();
                const pubkey = pubkeyOf(joiner);
                const popSig = bls.signatureWords(
                    bls.sign(joiner.bls381Sk, popMessage(pubkey, owner.address, joiner.ed25519), bls.REGISTRATION_DST),
                );
                await (await rewards[BLS381.addBLSPublicKey](bls.pubkeyWords(pubkey), popSig, [joiner.ed25519, 0, 0, 0], [])).wait();
                const timestamp = await time.latest();
                const signature = await signRemoval(bls.EXIT_DST, joiner.ed25519, timestamp);
                await expect(rewards[BLS381.exit](joiner.ed25519, timestamp, signature, []))
                    .to.be.revertedWithCustomError(rewards, "ExitTooEarly");
            });

            it("emits the V2 events for a leave request and an exit after the wait time", async function () {
                const key = [...(await rewards.bls381Pubkey(target.id))];
                expect(key).to.deep.equal(pubkeyWordsOf(target));
                expect(
                    await eventArgs(rewards.initiateExitBLSPublicKey(target.id), rewards, "ServiceNodeExitRequestV2"),
                ).to.deep.equal([target.id, owner.address, target.ed25519, key]);
                await time.increase(EXIT_WAIT_TIME);
                expect(
                    await eventArgs(rewards.exitBLSPublicKeyAfterWaitTime(target.id), rewards, "ServiceNodeExitV2"),
                ).to.deep.equal([target.id, owner.address, setup.STAKING_REQUIREMENT, target.ed25519, key]);
            });

            it("carries the keys of nodes registered after the switch in their removal events", async function () {
                const joiners = [setup.testNode(61), setup.testNode(62)];
                await (await token.approve(rewardsAddress, 2n * setup.STAKING_REQUIREMENT)).wait();
                for (const joiner of joiners) {
                    const pubkey = pubkeyOf(joiner);
                    const popSig = bls.signatureWords(
                        bls.sign(joiner.bls381Sk, popMessage(pubkey, owner.address, joiner.ed25519), bls.REGISTRATION_DST),
                    );
                    await expect(
                        rewards[BLS381.addBLSPublicKey](bls.pubkeyWords(pubkey), popSig, [joiner.ed25519, 0, 0, 0], []),
                    ).to.emit(rewards, "NewServiceNodeV3");
                    joiner.id = await rewards.ed25519ToServiceNodeID(joiner.ed25519);
                }
                const everyone = [...nodes, ...joiners];
                await time.increase(MINIMUM_EXIT_AGE);

                const [leaver, liquidated] = joiners;
                const leaverKey = [...(await rewards.bls381Pubkey(leaver.id))];
                expect(leaverKey).to.deep.equal(pubkeyWordsOf(leaver));
                expect(
                    await eventArgs(rewards.initiateExitBLSPublicKey(leaver.id), rewards, "ServiceNodeExitRequestV2"),
                ).to.deep.equal([leaver.id, owner.address, leaver.ed25519, leaverKey]);
                let timestamp = await time.latest();
                let signature = networkSignature(everyone, [], removalMessage(leaver.ed25519, timestamp), bls.EXIT_DST);
                expect(
                    await eventArgs(rewards[BLS381.exit](leaver.ed25519, timestamp, signature, []), rewards, "ServiceNodeExitV2"),
                ).to.deep.equal([leaver.id, owner.address, setup.STAKING_REQUIREMENT, leaver.ed25519, leaverKey]);

                const remaining = everyone.filter((n) => n !== leaver);
                const liquidatedKey = [...(await rewards.bls381Pubkey(liquidated.id))];
                expect(liquidatedKey).to.deep.equal(pubkeyWordsOf(liquidated));
                timestamp = await time.latest();
                signature = networkSignature(remaining, [], removalMessage(liquidated.ed25519, timestamp), bls.LIQUIDATE_DST);
                const events = await removalEvents(rewards[BLS381.liquidate](liquidated.ed25519, timestamp, signature, []), rewards);
                const ratioSum = BigInt(setup.LIQUIDATOR_RATIO + setup.POOL_RATIO + setup.RECIPIENT_RATIO);
                const liquidatorAmount = (setup.STAKING_REQUIREMENT * BigInt(setup.LIQUIDATOR_RATIO)) / ratioSum;
                const poolAmount = (setup.STAKING_REQUIREMENT * BigInt(setup.POOL_RATIO) - 1n) / ratioSum + 1n;
                expect(events).to.deep.equal([
                    ["ServiceNodeLiquidatedV2", [liquidated.id, owner.address, liquidated.ed25519, liquidatedKey]],
                    [
                        "ServiceNodeExitV2",
                        [
                            liquidated.id,
                            owner.address,
                            setup.STAKING_REQUIREMENT - liquidatorAmount - poolAmount,
                            liquidated.ed25519,
                            liquidatedKey,
                        ],
                    ],
                ]);
            });
        });

        it("rederives the BLS12-381 aggregate, key count and node count", async function () {
            await (await rewards.rederiveTotalNodesAndAggregatePubkey()).wait();
            expect(await rewards.totalNodes()).to.equal(NODE_COUNT);
            expect(await rewards.bls381KeyCount()).to.equal(NODE_COUNT);
            expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(
                bls.pubkeyWords(bls.aggregatePubkey(nodes.map((node) => node.bls381Sk))),
            );
        });
    });

    // A BLS12-381 key belongs to at most one node: the network registers only one node per key, so
    // the contract must not hold two.
    describe("duplicate BLS12-381 keys", function () {
        let nodes;
        const load = (eds, keys) => rewards.loadBLS381Pubkeys(eds, keys);
        const keyOf = (index) => bls.pubkeyWords(bls.publicKey(bls.secretKey(index)));

        beforeEach(async function () {
            await (await rewards.start()).wait();
            nodes = await setup.registerBN254Nodes(rewards, token, bn256g2, owner, [0, 1, 2, 3, 4]);
            await (await rewards.pause()).wait();
        });

        describe("while loading", function () {
            it("rejects a key that another node already has", async function () {
                await (await load([nodes[0].ed25519], [pubkeyWordsOf(nodes[0])])).wait();
                await expect(load([nodes[1].ed25519], [pubkeyWordsOf(nodes[0])]))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyAlreadyExists")
                    .withArgs(nodes[0].id);
            });

            it("rejects a key given to two nodes in one call", async function () {
                await expect(load([nodes[0].ed25519, nodes[1].ed25519], [pubkeyWordsOf(nodes[0]), pubkeyWordsOf(nodes[0])]))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyAlreadyExists")
                    .withArgs(nodes[0].id);
            });

            it("accepts a node's own key again", async function () {
                await (await load([nodes[0].ed25519], [pubkeyWordsOf(nodes[0])])).wait();
                await expect(load([nodes[0].ed25519, nodes[0].ed25519], [pubkeyWordsOf(nodes[0]), pubkeyWordsOf(nodes[0])]))
                    .to.emit(rewards, "BLS381PubkeysLoaded");
            });

            it("frees a node's old key when the node is given another", async function () {
                await (await load([nodes[0].ed25519], [keyOf(500)])).wait();
                await (await load([nodes[0].ed25519], [pubkeyWordsOf(nodes[0])])).wait();
                await expect(load([nodes[1].ed25519], [keyOf(500)])).to.emit(rewards, "BLS381PubkeysLoaded");
            });
        });

        describe("after the switch", function () {
            const joiner = setup.testNode(60);
            const FOLD_STAKE = 25_000n * 10n ** 18n;

            beforeEach(async function () {
                await setup.loadKeys(rewards, nodes);
                await (await rewards.activateBLS381()).wait();
                await (await rewards.unpause()).wait();
                await (await token.approve(rewardsAddress, 2n * setup.STAKING_REQUIREMENT)).wait();
                await (await token.transfer(rewardsAddress, setup.STAKING_REQUIREMENT)).wait();
            });

            // Returns the key of test node `index` and its proof of possession for `joiner` with
            // operator `operator`.
            function keyAndPop(index, operator = owner.address) {
                const sk = bls.secretKey(index);
                const pubkey = bls.publicKey(sk);
                const popSig = bls.signatureWords(bls.sign(sk, popMessage(pubkey, operator, joiner.ed25519), bls.REGISTRATION_DST));
                return [bls.pubkeyWords(pubkey), popSig];
            }

            function registerWithKeyOf(index) {
                return rewards[BLS381.addBLSPublicKey](...keyAndPop(index), [joiner.ed25519, 0, 0, 0], []);
            }

            async function remove(fn, dst, node) {
                await time.increase(MINIMUM_EXIT_AGE);
                const timestamp = await time.latest();
                const signature = networkSignature(nodes, [], removalMessage(node.ed25519, timestamp), dst);
                await (await rewards[fn](node.ed25519, timestamp, signature, [])).wait();
            }

            it("rejects registering a key that another node has", async function () {
                await expect(registerWithKeyOf(nodes[1].index))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyAlreadyExists")
                    .withArgs(nodes[1].id);
            });

            it("still rejects a key that another node has after rederiving", async function () {
                await (await rewards.rederiveTotalNodesAndAggregatePubkey()).wait();
                await expect(registerWithKeyOf(nodes[4].index))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyAlreadyExists")
                    .withArgs(nodes[4].id);
            });

            it("registers a node's key again after the node exits", async function () {
                await remove(BLS381.exit, bls.EXIT_DST, nodes[2]);
                await expect(registerWithKeyOf(nodes[2].index)).to.emit(rewards, "NewServiceNodeV3");
            });

            it("registers a node's key again after the node is liquidated", async function () {
                await remove(BLS381.liquidate, bls.LIQUIDATE_DST, nodes[3]);
                await expect(registerWithKeyOf(nodes[3].index)).to.emit(rewards, "NewServiceNodeV3");
            });

            it("rejects staking FOLD with a key that another node has", async function () {
                const foldToken = await (await ethers.getContractFactory("MockERC20")).deploy("FOLD Token", "FOLD", FOLD_STAKE);
                rewards = await upgrades.upgradeProxy(rewards, await linkedFactory("contracts/ServiceNodeRewards.sol:ServiceNodeRewards"), {
                    ...LINKED_LIBRARIES,
                    call: { fn: "initializeV2", args: [foldToken.target, FOLD_STAKE, FOLD_STAKE, 0] },
                });
                await (await foldToken.approve(rewardsAddress, FOLD_STAKE)).wait();
                await expect(rewards.addBLSPublicKeyFOLD(...keyAndPop(nodes[1].index), [joiner.ed25519, 0, 0, 0], []))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyAlreadyExists")
                    .withArgs(nodes[1].id);
            });

            it("rejects the contribution that would register a contribution contract with a key that another node has", async function () {
                const factory = await upgrades.deployProxy(
                    await linkedFactory("contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory"),
                    [rewardsAddress], LINKED_LIBRARIES);
                const receipt = await (await factory.deploySESH(...keyAndPop(nodes[1].index), [joiner.ed25519, 0, 0, 0], [], false)).wait();
                const created = receipt.logs.map((log) => factory.interface.parseLog(log))
                    .find((e) => e && e.name === "NewServiceNodeContributionContractV2");
                const contract = await ethers.getContractAt("contracts/ServiceNodeContribution.sol:ServiceNodeContribution",
                                                            created.args.contributorContract);
                await (await token.approve(contract.target, setup.STAKING_REQUIREMENT)).wait();
                await expect(contract.contributeFunds(setup.STAKING_REQUIREMENT, ethers.ZeroAddress))
                    .to.be.revertedWithCustomError(rewards, "BLS381PubkeyAlreadyExists")
                    .withArgs(nodes[1].id);
            });
        });
    });

    describe("a fresh deployment", function () {
        it("can switch with no nodes and then register nodes", async function () {
            await (await rewards.pause()).wait();
            await expect(rewards.activateBLS381()).to.emit(rewards, "BLS381Activated").withArgs(0);
            await (await rewards.unpause()).wait();
            await (await rewards.start()).wait();
            const node = setup.testNode(70);
            await (await token.approve(rewardsAddress, setup.STAKING_REQUIREMENT)).wait();
            const pubkey = pubkeyOf(node);
            const popSig = bls.signatureWords(
                bls.sign(node.bls381Sk, popMessage(pubkey, owner.address, node.ed25519), bls.REGISTRATION_DST),
            );
            await expect(rewards[BLS381.addBLSPublicKey](bls.pubkeyWords(pubkey), popSig, [node.ed25519, 0, 0, 0], []))
                .to.emit(rewards, "NewServiceNodeV3");
            expect([...(await rewards.bls381AggregatePubkey())]).to.deep.equal(bls.pubkeyWords(pubkey));
        });
    });
});
