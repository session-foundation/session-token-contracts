// Shared setup for the tests that drive the rewards contract through the switch to BLS12-381.

const { ethers, upgrades } = require("hardhat");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const bls = require("../../scripts/bls381.js");
const bn254 = require("./bn254.js");

const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";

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

/**
 * Deploys a token, a reward pool and a rewards contract (or a contract derived from it), each
 * behind a proxy, with the pool paying out to the rewards contract.
 */
async function deployRewards(contractName = REWARDS) {
    const [owner] = await ethers.getSigners();
    const token = await deployToken();
    const foundationPool = await deployPool(token);
    const rewards = await upgrades.deployProxy(
        await linkedFactory(contractName),
        initArgs(await token.getAddress(), await foundationPool.getAddress()),
        LINKED_LIBRARIES,
    );
    await (await foundationPool.setBeneficiary(await rewards.getAddress())).wait();
    return { owner, foundationPool, token, rewards };
}

/**
 * Deploys a reward pool for `token` behind a proxy, with no beneficiary yet: the rewards contract
 * that it pays out to is set with `setBeneficiary`.
 */
async function deployPool(token) {
    return upgrades.deployProxy(await ethers.getContractFactory("contracts/RewardRatePool.sol:RewardRatePool"),
                                [ethers.ZeroAddress, await token.getAddress()]);
}

/**
 * Deploys a token, a reward pool and a rewards contract with the test nodes `indices`, staked by
 * the first signer, as mainnet got its nodes: the nodes are seeded into the pre-BLS12-381
 * implementation, which is then upgraded to the current one with `initializeV2`, without a new
 * token.  The contract is not started.  Returns the contracts and the nodes with their IDs.
 */
async function deploySeededRewards(indices) {
    const [owner] = await ethers.getSigners();
    const token = await deployToken();
    const foundationPool = await deployPool(token);
    const legacy = await upgrades.deployProxy(
        await ethers.getContractFactory(LEGACY_REWARDS),
        initArgs(await token.getAddress(), await foundationPool.getAddress()),
    );
    await (await foundationPool.setBeneficiary(await legacy.getAddress())).wait();
    const nodes = await seedNodes(legacy, owner.address, indices);
    const current = await linkedFactory(REWARDS);
    const rewards = await upgrades.upgradeProxy(legacy, current, {
        ...LINKED_LIBRARIES,
        call: { fn: "initializeV2", args: [ethers.ZeroAddress, 0, 0, 0] },
    });
    return { owner, foundationPool, token, rewards, nodes };
}

/**
 * Registers the test nodes `indices` with the started `rewards` in BN254 mode, each as a solo node
 * of `signer`, which must hold `token` for their stakes, and returns them with their IDs.
 * `hasher` is a `bn254Hasher`.
 */
async function registerBN254Nodes(rewards, token, hasher, signer, indices) {
    const nodes = indices.map(testNode);
    const add = "addBLSPublicKey((uint256,uint256),(uint256,uint256,uint256,uint256),(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
    for (const node of nodes) {
        const pop = await bn254.proofOfPossession(hasher, rewards, node.bn254Sk, signer.address, node.ed25519);
        await (await token.connect(signer).approve(await rewards.getAddress(), STAKING_REQUIREMENT)).wait();
        await (await rewards.connect(signer)[add](bn254.pubkey(node.bn254Sk), pop, [node.ed25519, 0, 0, 0], [])).wait();
        node.id = await rewards.ed25519ToServiceNodeID(node.ed25519);
    }
    return nodes;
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
 * Seeds the not yet started `rewards`, which must be the pre-BLS12-381 implementation, with the
 * test nodes `indices`, staked by `staker`, and returns them with their IDs.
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
    deployPool,
    deploySeededRewards,
    registerBN254Nodes,
    bn254Hasher,
    testNode,
    seedNodes,
    loadKeys,
    switchToBLS381,
};
