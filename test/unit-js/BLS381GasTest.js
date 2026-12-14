const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const bls = require("./bls381.js");
const setup = require("./rewardsSetup.js");

const ADD = "addBLSPublicKey(bytes32[3],bytes32[6],(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
const UPDATE = "updateRewardsBalances(address,bytes,bytes32[6],uint64[])";
const EXIT = "exitBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";
const LIQUIDATE = "liquidateBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";

// Arbitrum One's gas limit for a transaction.
const TRANSACTION_GAS_LIMIT = 32_000_000n;
// 901 nodes give a non-signer threshold of 300.
const NODE_COUNT = 901;
const MAX_NON_SIGNERS = 300;
const MINIMUM_EXIT_AGE = 2 * 60 * 60;

// Measures the gas used by the BLS12-381 operations of the rewards contract at network scale and
// prints it, so that changes to the cost are visible.
describe("BLS12-381 gas use", function () {
    this.timeout(0);
    let owner, other;
    let token, rewards, nodes, chainId, rewardsAddress;

    function report(what, gas) {
        console.log(`        ${what}: ${gas} gas`);
    }

    function popFor(node, operator) {
        const pubkey = bls.publicKey(node.bls381Sk);
        const message = ethers.solidityPacked(
            ["uint256", "address", "bytes", "address", "uint256"],
            [chainId, rewardsAddress, bls.pubkeyBytes(pubkey), operator, node.ed25519],
        );
        return bls.signatureWords(bls.sign(node.bls381Sk, message, bls.REGISTRATION_DST));
    }

    function signedBy(nonSigners, message, dst) {
        const skipped = new Set(nonSigners.map((node) => node.index));
        return bls.signatureWords(bls.sign(nodes.filter((n) => !skipped.has(n.index)).map((n) => n.bls381Sk), message, dst));
    }

    before(async function () {
        [owner, other] = await ethers.getSigners();
        ({ token, rewards } = await setup.deployRewards());
        chainId = (await ethers.provider.getNetwork()).chainId;
        rewardsAddress = await rewards.getAddress();
        nodes = await setup.seedNodes(rewards, owner.address, [...Array(NODE_COUNT).keys()]);
        await (await rewards.start()).wait();
        await (await rewards.pause()).wait();
    });

    it("loads keys and finds the largest batch that fits in a transaction", async function () {
        // Returns the gas that loading `count` keys needs, or undefined if it needs more than a
        // transaction may use.
        const batchGas = async (count) => {
            try {
                return await rewards.loadBLS381Pubkeys.estimateGas(
                    nodes.slice(0, count).map((n) => n.ed25519),
                    nodes.slice(0, count).map((n) => bls.pubkeyWords(bls.publicKey(n.bls381Sk))),
                    { gasLimit: TRANSACTION_GAS_LIMIT },
                );
            } catch {
                return undefined;
            }
        };
        const one = await batchGas(1);
        const hundred = await batchGas(100);
        const perNode = (hundred - one) / 99n;
        let largest = Number((TRANSACTION_GAS_LIMIT - one) / perNode) + 1;
        while ((await batchGas(largest)) === undefined) largest -= 1;
        report("loadBLS381Pubkeys, 1 key", one);
        report("loadBLS381Pubkeys, 100 keys", hundred);
        report("loadBLS381Pubkeys, per additional key", perNode);
        report(`loadBLS381Pubkeys, ${largest} keys (the most under ${TRANSACTION_GAS_LIMIT})`, await batchGas(largest));
        expect(largest).to.be.greaterThan(300);

        await setup.loadKeys(rewards, nodes);
        const activation = await rewards.activateBLS381();
        report("activateBLS381", (await activation.wait()).gasUsed);

        // After the switch both calls only repeat their events.
        const repeated = nodes.slice(0, 100);
        const reload = await rewards.loadBLS381Pubkeys(
            repeated.map((n) => n.ed25519),
            repeated.map((n) => bls.pubkeyWords(bls.publicKey(n.bls381Sk))),
        );
        const reloadGas = (await reload.wait()).gasUsed;
        report("loadBLS381Pubkeys after the switch, 100 unchanged keys", reloadGas);
        const reactivation = await rewards.activateBLS381();
        report("activateBLS381 after the switch", (await reactivation.wait()).gasUsed);
        await (await rewards.unpause()).wait();
        await (await token.transfer(rewardsAddress, 10n * setup.STAKING_REQUIREMENT)).wait();
    });

    it("verifies reward signatures", async function () {
        let amount = 1000n;
        for (const count of [0, 10, MAX_NON_SIGNERS]) {
            amount += 1n;
            const nonSigners = nodes.slice(0, count);
            const balances = ethers.solidityPacked(["address", "uint256"], [token.target, amount]);
            const message = ethers.solidityPacked(
                ["uint256", "address", "address", "bytes"],
                [chainId, rewardsAddress, other.address, balances],
            );
            const tx = await rewards[UPDATE](
                other.address,
                balances,
                signedBy(nonSigners, message, bls.REWARDS_DST),
                nonSigners.map((n) => n.id),
                { gasLimit: setup.LOAD_GAS_LIMIT },
            );
            report(`updateRewardsBalances, one token, ${count} non-signers of ${NODE_COUNT}`, (await tx.wait()).gasUsed);
        }
    });

    it("registers nodes", async function () {
        await (await token.approve(rewardsAddress, 2n * setup.STAKING_REQUIREMENT)).wait();
        const solo = setup.testNode(NODE_COUNT);
        const pubkey = bls.pubkeyWords(bls.publicKey(solo.bls381Sk));
        let tx = await rewards[ADD](pubkey, popFor(solo, owner.address), [solo.ed25519, 1, 2, 0], []);
        report("addBLSPublicKey, solo", (await tx.wait()).gasUsed);
        nodes.push(solo);

        const multi = setup.testNode(NODE_COUNT + 1);
        // The operator stakes the minimum quarter and nine others share the rest.
        const share = (setup.STAKING_REQUIREMENT - setup.STAKING_REQUIREMENT / 4n) / 9n;
        const contributors = [...Array(10).keys()].map((i) => [
            [ethers.toBeHex(0x1000 + i, 20), ethers.toBeHex(0x1000 + i, 20)],
            i === 0 ? setup.STAKING_REQUIREMENT - 9n * share : share,
        ]);
        tx = await rewards[ADD](
            bls.pubkeyWords(bls.publicKey(multi.bls381Sk)),
            popFor(multi, contributors[0][0][0]),
            [multi.ed25519, 1, 2, 0],
            contributors,
        );
        report("addBLSPublicKey, 10 contributors", (await tx.wait()).gasUsed);
        nodes.push(multi);
    });

    it("exits and liquidates nodes", async function () {
        const request = await rewards.initiateExitBLSPublicKey(nodes[NODE_COUNT - 3].id);
        report("initiateExitBLSPublicKey", (await request.wait()).gasUsed);
        await time.increase(MINIMUM_EXIT_AGE);
        for (const [what, fn, dst, node] of [
            ["exitBLSPublicKeyWithSignature", EXIT, bls.EXIT_DST, nodes[NODE_COUNT - 1]],
            ["liquidateBLSPublicKeyWithSignature", LIQUIDATE, bls.LIQUIDATE_DST, nodes[NODE_COUNT - 2]],
        ]) {
            const timestamp = await time.latest();
            const message = ethers.solidityPacked(
                ["uint256", "address", "uint256", "uint256"],
                [chainId, rewardsAddress, node.ed25519, timestamp],
            );
            const tx = await rewards[fn](node.ed25519, timestamp, signedBy([], message, dst), []);
            report(`${what}, no non-signers`, (await tx.wait()).gasUsed);
            nodes = nodes.filter((n) => n !== node);
        }
    });
});

// Measures what the BN254 reward update costs existing users before the switch, when the upgraded
// contract verifies the signature through the linked SignatureVerifier library, compared with the
// deployed implementation, which verifies it in its own code.  The BN254 hash to G2 takes a number
// of attempts that depends on the message, so both implementations are given exactly the same calls,
// from the same chain state.
describe("BN254 gas use before and after the upgrade", function () {
    this.timeout(0);
    const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";
    const BN254_UPDATE = "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])";
    const BN254_NODE_COUNT = 100;
    const BN254_NON_SIGNERS = [0, 10];

    it("compares a BN254 reward update on the deployed and the upgraded implementation", async function () {
        const { network, upgrades } = require("hardhat");
        const bn254 = require("./bn254.js");
        const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
        const [owner, foundationPool, recipient] = await ethers.getSigners();
        const token = await setup.deployToken();
        let rewards = await upgrades.deployProxy(
            await ethers.getContractFactory(LEGACY_REWARDS),
            setup.initArgs(await token.getAddress(), foundationPool.address),
        );
        const hasher = await setup.bn254Hasher();
        const nodes = await setup.seedNodes(rewards, owner.address, [...Array(BN254_NODE_COUNT).keys()]);
        await (await rewards.start()).wait();

        const calls = [];
        for (const [i, count] of BN254_NON_SIGNERS.entries()) {
            const amount = 1000n + BigInt(i);
            const signers = nodes.slice(count).map((node) => node.bn254Sk);
            const message = await bn254.rewardMessage(rewards, recipient.address, amount);
            const signature = await bn254.sign(hasher, rewards, signers, message);
            calls.push([recipient.address, amount, signature, nodes.slice(0, count).map((node) => node.id)]);
        }
        async function gasOfCalls() {
            const gas = [];
            for (const call of calls) gas.push((await (await rewards[BN254_UPDATE](...call)).wait()).gasUsed);
            return gas;
        }

        const snapshot = await network.provider.send("evm_snapshot");
        const deployed = await gasOfCalls();
        await network.provider.send("evm_revert", [snapshot]);
        const upgradedFactory = await linkedFactory("contracts/ServiceNodeRewards.sol:ServiceNodeRewards");
        rewards = await upgrades.upgradeProxy(rewards, upgradedFactory, LINKED_LIBRARIES);
        const upgraded = await gasOfCalls();
        for (const [i, count] of BN254_NON_SIGNERS.entries()) {
            console.log(
                `        BN254 updateRewardsBalance, ${count} non-signers of ${BN254_NODE_COUNT}: ` +
                    `${deployed[i]} gas deployed, ${upgraded[i]} gas upgraded, ` +
                    `difference ${upgraded[i] - deployed[i]}`,
            );
        }
        expect(upgraded).to.have.length(deployed.length);
    });
});
