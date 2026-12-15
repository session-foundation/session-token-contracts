const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const bls = require("../../scripts/bls381.js");
const bn254 = require("./bn254.js");
const setup = require("./rewardsSetup.js");

const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";
const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const BN254_ADD =
    "addBLSPublicKey((uint256,uint256),(uint256,uint256,uint256,uint256),(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
const BN254_UPDATE = "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])";
const BN254_EXIT = "exitBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";
const BN254_LIQUIDATE =
    "liquidateBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";
const BLS381_UPDATE = "updateRewardsBalances(address,bytes,bytes32[6],uint64[])";

// Storage layout of the deployed contract (see the compiler's storage layout output).
const LAST_STATE_SLOT = 27;
const SERVICE_NODES_SLOT = 16;
const SERVICE_NODE_SLOTS = 10;
const CONTRIBUTORS_FIELD = 8;
const CONTRIBUTOR_SLOTS = 3;
const RECIPIENTS_SLOT = 17;
const RECIPIENT_SLOTS = 2;
const SERVICE_NODE_IDS_SLOT = 18;
const ED25519_IDS_SLOT = 27;
const MINIMUM_EXIT_AGE = 2 * 60 * 60;
const EXIT_WAIT_TIME = 30 * 24 * 60 * 60;

/** Returns the base slot of an ERC-7201 namespace. */
function namespaceSlot(id) {
    const hash = BigInt(ethers.keccak256(ethers.toUtf8Bytes(id))) - 1n;
    return BigInt(ethers.keccak256(ethers.toBeHex(hash, 32))) & ~0xffn;
}

function mappingSlot(key, slot) {
    return BigInt(ethers.keccak256(ethers.concat([key, ethers.toBeHex(slot, 32)])));
}

describe("Upgrading the rewards contract from the pre-BLS12-381 implementation", function () {
    let owner, foundationPool, operator, recipient;
    let token, rewards, bn256g2;
    let current;

    // Returns every storage slot that the legacy contract uses for its state.
    async function storageSlots() {
        const slots = [];
        for (let slot = 0; slot <= LAST_STATE_SLOT; slot++) slots.push(BigInt(slot));
        for (const id of [0n, ...Array.from({ length: Number(await rewards.nextServiceNodeID()) }, (_, i) => BigInt(i))]) {
            const base = mappingSlot(ethers.toBeHex(id, 32), SERVICE_NODES_SLOT);
            for (let i = 0n; i < SERVICE_NODE_SLOTS; i++) slots.push(base + i);
            const contributors = BigInt(ethers.keccak256(ethers.toBeHex(base + BigInt(CONTRIBUTORS_FIELD), 32)));
            const sn = await rewards.serviceNodes(id);
            for (let i = 0n; i < BigInt(sn.contributors.length * CONTRIBUTOR_SLOTS); i++) slots.push(contributors + i);
            slots.push(mappingSlot(ethers.toBeHex(sn.ed25519Pubkey, 32), ED25519_IDS_SLOT));
            const key = ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [sn.blsPubkey.X, sn.blsPubkey.Y]);
            slots.push(mappingSlot(key, SERVICE_NODE_IDS_SLOT));
        }
        for (const address of [owner.address, operator.address, recipient.address]) {
            const base = mappingSlot(ethers.zeroPadValue(address, 32), RECIPIENTS_SLOT);
            for (let i = 0n; i < RECIPIENT_SLOTS; i++) slots.push(base + i);
        }
        for (const id of ["openzeppelin.storage.Initializable", "openzeppelin.storage.Ownable",
                          "openzeppelin.storage.Ownable2Step", "openzeppelin.storage.Pausable"]) {
            const base = namespaceSlot(id);
            slots.push(base, base + 1n);
        }
        return slots;
    }

    async function readStorage(slots) {
        const address = await rewards.getAddress();
        return Promise.all(slots.map((slot) => ethers.provider.getStorage(address, slot)));
    }

    async function register(node, contributors) {
        const operatorAddress = contributors.length ? contributors[0].staker.addr : owner.address;
        const pop = await bn254.proofOfPossession(bn256g2, rewards, node.bn254Sk, operatorAddress, node.ed25519);
        await (await token.approve(await rewards.getAddress(), setup.STAKING_REQUIREMENT)).wait();
        await (await rewards[BN254_ADD](bn254.pubkey(node.bn254Sk), pop, [node.ed25519, 1, 2, 0], contributors)).wait();
        node.id = await rewards.ed25519ToServiceNodeID(node.ed25519);
        current.push(node);
    }

    function signers(nonSigners) {
        return current.filter((node) => !nonSigners.includes(node)).map((node) => node.bn254Sk);
    }

    async function updateRewards(amount, nonSigners) {
        const message = await bn254.rewardMessage(rewards, recipient.address, amount);
        const signature = await bn254.sign(bn256g2, rewards, signers(nonSigners), message);
        return rewards[BN254_UPDATE](recipient.address, amount, signature, nonSigners.map((node) => node.id));
    }

    async function remove(node, liquidate) {
        const timestamp = await time.latest();
        const tag = liquidate ? await rewards.liquidateTag() : await rewards.exitTag();
        const signature = await bn254.sign(bn256g2, rewards, signers([]), bn254.removalMessage(tag, node.bn254Sk, timestamp));
        const tx = await rewards[liquidate ? BN254_LIQUIDATE : BN254_EXIT](bn254.pubkey(node.bn254Sk), timestamp, signature, []);
        current = current.filter((n) => n !== node);
        return tx;
    }

    beforeEach(async function () {
        [owner, , operator, recipient] = await ethers.getSigners();
        token = await setup.deployToken();
        foundationPool = await setup.deployPool(token);
        const legacy = await ethers.getContractFactory(LEGACY_REWARDS);
        rewards = await upgrades.deployProxy(
            legacy,
            setup.initArgs(await token.getAddress(), await foundationPool.getAddress()),
        );
        await (await foundationPool.setBeneficiary(await rewards.getAddress())).wait();
        bn256g2 = await setup.bn254Hasher();
        await (await token.transfer(await rewards.getAddress(), 10n * setup.STAKING_REQUIREMENT)).wait();

        // Real BN254 activity: seeding, registrations, a reward update and claim, a leave
        // request, an exit and a liquidation.
        current = await setup.seedNodes(rewards, owner.address, [0, 1, 2, 3, 4]);
        await (await rewards.start()).wait();
        await register(setup.testNode(5), []);
        await register(setup.testNode(6), [
            { staker: { addr: operator.address, beneficiary: operator.address }, stakedAmount: setup.STAKING_REQUIREMENT / 2n },
            { staker: { addr: owner.address, beneficiary: recipient.address }, stakedAmount: setup.STAKING_REQUIREMENT / 2n },
        ]);
        await (await updateRewards(5_000_000n, [current[0]])).wait();
        await (await rewards.connect(recipient)["claimRewards(uint256)"](1_000_000n)).wait();
        await (await rewards.initiateExitBLSPublicKey(current[1].id)).wait();
        await time.increase(MINIMUM_EXIT_AGE);
        await (await remove(current[2], true)).wait();
        await (await remove(current[2], false)).wait();
        await (await rewards.setClaimThreshold(123_456_789_000_000n)).wait();
    });

    it("passes OpenZeppelin's upgrade validation", async function () {
        await upgrades.validateUpgrade(
            await ethers.getContractFactory(LEGACY_REWARDS),
            await linkedFactory(REWARDS),
            LINKED_LIBRARIES,
        );
    });

    it("keeps all state, keeps working in BN254 mode and then switches", async function () {
        expect(await rewards.VERSION()).to.equal(1);
        const slots = await storageSlots();
        const before = await readStorage(slots);
        // The populated contract has about 100 non-zero slots; this makes sure the comparison below
        // is not of mostly empty storage.
        expect(before.filter((value) => BigInt(value) !== 0n).length).to.be.greaterThan(90);
        const nodesBefore = await rewards.allServiceNodeIDs();
        const aggregateBefore = await rewards.aggregatePubkey();

        // As on mainnet, the upgrade calls initializeV2, here without a new token.
        rewards = await upgrades.upgradeProxy(rewards, await linkedFactory(REWARDS), {
            ...LINKED_LIBRARIES,
            call: { fn: "initializeV2", args: [ethers.ZeroAddress, 0, 0, 0] },
        });
        expect(await rewards.VERSION()).to.equal(2);
        // initializeV2 raises the initialised version to 2 and leaves the rest of the state alone.
        const initialized = slots.indexOf(namespaceSlot("openzeppelin.storage.Initializable"));
        const expected = [...before];
        expected[initialized] = ethers.toBeHex(2, 32);
        expect(await readStorage(slots)).to.deep.equal(expected);
        expect(await rewards.allServiceNodeIDs()).to.deep.equal(nodesBefore);
        expect(await rewards.aggregatePubkey()).to.deep.equal(aggregateBefore);
        expect(await rewards.bls381Active()).to.equal(false);
        expect(await rewards.bls381KeyCount()).to.equal(0);

        // The BN254 flows work as before the upgrade.  A BN254 reward update is of SESH alone, and
        // records SESH's lifetime balance in the per-token record.
        await register(setup.testNode(7), []);
        await expect(updateRewards(9_000_000n, [current[0]]))
            .to.emit(rewards, "RewardsBalanceUpdated")
            .withArgs(recipient.address, token.target, 9_000_000n, 5_000_000n);
        expect((await rewards.recipientBalances(recipient.address, token.target)).rewards).to.equal(9_000_000n);
        await time.increase(MINIMUM_EXIT_AGE);
        await expect(remove(current[2], false)).to.emit(rewards, "ServiceNodeExit");
        await expect(remove(current[2], true)).to.emit(rewards, "ServiceNodeLiquidated");
        await time.increase(EXIT_WAIT_TIME);
        const leaver = current.find((node) => node.index === 1);
        await expect(rewards.exitBLSPublicKeyAfterWaitTime(leaver.id)).to.emit(rewards, "ServiceNodeExit");
        current = current.filter((node) => node !== leaver);

        // Then the switch, and a BLS12-381 reward update signed by every remaining node.
        await setup.switchToBLS381(rewards, current);
        expect(await rewards.bls381KeyCount()).to.equal(current.length);
        const chainId = (await ethers.provider.getNetwork()).chainId;
        const balances = ethers.solidityPacked(["address", "uint256"], [token.target, 20_000_000n]);
        const message = ethers.solidityPacked(
            ["uint256", "address", "address", "bytes"],
            [chainId, await rewards.getAddress(), recipient.address, balances],
        );
        const signature = bls.signatureWords(bls.sign(current.map((node) => node.bls381Sk), message, bls.REWARDS_DST));
        await expect(rewards[BLS381_UPDATE](recipient.address, balances, signature, []))
            .to.emit(rewards, "RewardsBalanceUpdated")
            .withArgs(recipient.address, token.target, 20_000_000n, 9_000_000n);
        expect((await rewards.recipientBalances(recipient.address, token.target)).rewards).to.equal(20_000_000n);

        // Lifetime balances only rise, across the BN254 and the BLS12-381 updates.
        const lower = ethers.solidityPacked(["address", "uint256"], [token.target, 8_000_000n]);
        const lowerMessage = ethers.solidityPacked(
            ["uint256", "address", "address", "bytes"],
            [chainId, await rewards.getAddress(), recipient.address, lower],
        );
        const lowerSignature = bls.signatureWords(bls.sign(current.map((node) => node.bls381Sk), lowerMessage, bls.REWARDS_DST));
        await expect(rewards[BLS381_UPDATE](recipient.address, lower, lowerSignature, []))
            .to.be.revertedWithCustomError(rewards, "RecipientRewardsTooLow");
    });
});
