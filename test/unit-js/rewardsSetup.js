// Shared setup for the tests that drive the rewards contract through the switch to BLS12-381.

const { ethers, upgrades } = require("hardhat");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const bls = require("./bls381.js");
const bn254 = require("./bn254.js");

const STAKING_REQUIREMENT = 120_000_000_000n;
const TOKEN_SUPPLY = 240_000_000n * 1_000_000_000n;
const MAX_CONTRIBUTORS = 10;
const LIQUIDATOR_RATIO = 1;
const POOL_RATIO = 1;
const RECIPIENT_RATIO = 8;
// The seeding batch size is limited by gas: each seeded node costs about 400k gas.
const SEED_BATCH = 50;
// The load batch size is limited by gas: each loaded key costs about 90k gas.
const LOAD_BATCH = 150;
const LOAD_GAS_LIMIT = 30_000_000;

function initArgs(token, foundationPool) {
    return [token, foundationPool, STAKING_REQUIREMENT, MAX_CONTRIBUTORS, LIQUIDATOR_RATIO, POOL_RATIO, RECIPIENT_RATIO];
}

async function deployToken() {
    return (await ethers.getContractFactory("MockERC20")).deploy("SESH Token", "SESH", TOKEN_SUPPLY);
}

/** Deploys a token and a rewards contract (or a contract derived from it) behind a proxy. */
async function deployRewards(contractName = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards") {
    const [owner, foundationPool] = await ethers.getSigners();
    const token = await deployToken();
    const rewards = await upgrades.deployProxy(
        await linkedFactory(contractName),
        initArgs(await token.getAddress(), await foundationPool.getAddress()),
        LINKED_LIBRARIES,
    );
    return { owner, foundationPool, token, rewards };
}

/** Returns a deployed contract that computes BN254 message hashes as the rewards contract does. */
async function bn254Hasher() {
    return (await ethers.getContractFactory("BN256G2Test")).deploy();
}

/** Returns the keys of test node `index`. */
function testNode(index) {
    return {
        index,
        ed25519: 0x1000n + BigInt(index),
        bn254Sk: bn254.secretKey(index),
        bls381Sk: bls.secretKey(index),
    };
}

/**
 * Seeds the not yet started `rewards` with the test nodes `indices`, staked by `staker`, and
 * returns them with their IDs.
 */
async function seedNodes(rewards, staker, indices) {
    const nodes = indices.map(testNode);
    for (let start = 0; start < nodes.length; start += SEED_BATCH) {
        const batch = nodes.slice(start, start + SEED_BATCH).map((node) => ({
            blsPubkey: bn254.pubkey(node.bn254Sk),
            ed25519Pubkey: node.ed25519,
            addedTimestamp: 1,
            contributors: [
                { staker: { addr: staker, beneficiary: staker }, stakedAmount: STAKING_REQUIREMENT },
            ],
        }));
        await (await rewards.seedPublicKeyList(batch, { gasLimit: LOAD_GAS_LIMIT })).wait();
    }
    for (const node of nodes) node.id = await rewards.ed25519ToServiceNodeID(node.ed25519);
    return nodes;
}

/** Loads the BLS12-381 keys of `nodes` into the paused `rewards`. */
async function loadKeys(rewards, nodes) {
    for (let start = 0; start < nodes.length; start += LOAD_BATCH) {
        const batch = nodes.slice(start, start + LOAD_BATCH);
        await (
            await rewards.loadBLS381Pubkeys(
                batch.map((node) => node.ed25519),
                batch.map((node) => bls.pubkeyWords(bls.publicKey(node.bls381Sk))),
                { gasLimit: LOAD_GAS_LIMIT },
            )
        ).wait();
    }
}

/** Switches `rewards`, whose nodes are `nodes`, to BLS12-381 and leaves it unpaused. */
async function switchToBLS381(rewards, nodes) {
    await (await rewards.pause()).wait();
    await loadKeys(rewards, nodes);
    await (await rewards.activateBLS381()).wait();
    await (await rewards.unpause()).wait();
}

module.exports = {
    STAKING_REQUIREMENT,
    MAX_CONTRIBUTORS,
    LIQUIDATOR_RATIO,
    POOL_RATIO,
    RECIPIENT_RATIO,
    LOAD_GAS_LIMIT,
    initArgs,
    deployToken,
    deployRewards,
    bn254Hasher,
    testNode,
    seedNodes,
    loadKeys,
    switchToBLS381,
};
