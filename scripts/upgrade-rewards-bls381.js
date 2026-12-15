// Upgrades a deployed ServiceNodeRewards proxy, or one of its test variants, to the implementation
// that supports the switch to BLS12-381 signatures.  The upgrade is three transactions from the
// owner of the proxy's ProxyAdmin: deploy the ServiceNodeRewardsLib library, deploy the implementation
// linked against it, and call ProxyAdmin.upgradeAndCall.  The new implementation needs no
// initialisation call, because it starts in BN254 mode with its added state all zero.
//
// It does not use the OpenZeppelin upgrades plugin: a proxy deployed elsewhere has no record in
// this repository's .openzeppelin directory, and the plugin would write one there.
//
// Settings are taken from the environment:
//   PROXY                    the proxy's address
//   VARIANT                  ServiceNodeRewards, TestnetServiceNodeRewards or
//                            LocalDevnetServiceNodeRewards
//   EXPECTED_IMPLEMENTATION  the implementation the proxy must currently have
//   DRY_RUN=1                simulate on an in-process fork (FORK_URL, FORK_BLOCK and
//                            FORK_CHAIN_ID; see hardhat.config.js), impersonating the
//                            ProxyAdmin's owner, so that nothing is sent to the real network
//   CONFIRM=1                actually send the transactions when not a dry run
//
// A real run, from the account configured for the network, which must own the ProxyAdmin:
//   PROXY=... VARIANT=... EXPECTED_IMPLEMENTATION=... CONFIRM=1 \
//     npx hardhat run scripts/upgrade-rewards-bls381.js --network arbitrumSepolia
// Without CONFIRM=1 it checks the preconditions, prints the plan and stops.

const hre = require("hardhat");
const { ethers, network } = hre;

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
const MAX_CODE_SIZE = 24576;
const PROXY_ADMIN_INTERFACE_VERSION = "5.0.0";
const VARIANTS = {
    ServiceNodeRewards: "contracts/ServiceNodeRewards.sol:ServiceNodeRewards",
    TestnetServiceNodeRewards: "contracts/test/TestnetServiceNodeRewards.sol:TestnetServiceNodeRewards",
    LocalDevnetServiceNodeRewards: "contracts/test/LocalDevnetServiceNodeRewards.sol:LocalDevnetServiceNodeRewards",
};
const LIBRARY = "contracts/libraries/ServiceNodeRewardsLib.sol:ServiceNodeRewardsLib";

const PROXY_ADMIN_ABI = [
    "function owner() view returns (address)",
    "function UPGRADE_INTERFACE_VERSION() view returns (string)",
    "function upgradeAndCall(address proxy, address implementation, bytes data) payable",
];

// Functions that both the deployed and the new implementation have with the same signature and
// meaning in BN254 mode, so that reading them before and after the upgrade shows whether the
// upgrade kept the contract's state.
const STATE_ABI = [
    "function owner() view returns (address)",
    "function pendingOwner() view returns (address)",
    "function paused() view returns (bool)",
    "function isStarted() view returns (bool)",
    "function designatedToken() view returns (address)",
    "function foundationPool() view returns (address)",
    "function nextServiceNodeID() view returns (uint64)",
    "function totalNodes() view returns (uint256)",
    "function blsNonSignerThreshold() view returns (uint256)",
    "function blsNonSignerThresholdMax() view returns (uint256)",
    "function signatureExpiry() view returns (uint256)",
    "function proofOfPossessionTag() view returns (bytes32)",
    "function rewardTag() view returns (bytes32)",
    "function exitTag() view returns (bytes32)",
    "function liquidateTag() view returns (bytes32)",
    "function hashToG2Tag() view returns (bytes32)",
    "function stakingRequirement() view returns (uint256)",
    "function maxContributors() view returns (uint256)",
    "function liquidatorRewardRatio() view returns (uint256)",
    "function poolShareOfLiquidationRatio() view returns (uint256)",
    "function recipientRatio() view returns (uint256)",
    "function claimThreshold() view returns (uint256)",
    "function claimCycle() view returns (uint256)",
    "function currentClaimTotal() view returns (uint256)",
    "function currentClaimCycle() view returns (uint256)",
    "function lastHeightPubkeyWasAggregated() view returns (uint256)",
    "function numPubkeyAggregationsForHeight() view returns (uint256)",
    "function aggregatePubkey() view returns ((uint256 X, uint256 Y))",
    "function allServiceNodeIDs() view returns (uint64[] ids, (uint256 X, uint256 Y)[] pubkeys)",
    "function serviceNodes(uint64) view returns ((uint64 next, uint64 prev, address operator, (uint256 X, uint256 Y) blsPubkey, uint256 addedTimestamp, uint256 leaveRequestTimestamp, uint256 latestLeaveRequestTimestamp, uint256 deposit, ((address addr, address beneficiary) staker, uint256 stakedAmount)[] contributors, uint256 ed25519Pubkey))",
    "function recipients(address) view returns (uint256 rewards, uint256 claimed)",
    "function ed25519ToServiceNodeID(uint256) view returns (uint64)",
];

const SCALAR_READS = STATE_ABI.map((f) => ethers.FunctionFragment.from(f))
    .filter((f) => f.inputs.length === 0 && !["aggregatePubkey", "allServiceNodeIDs"].includes(f.name))
    .map((f) => f.name);

/** Converts an ethers result to plain arrays and strings, so that snapshots compare and print. */
function plain(value) {
    if (typeof value === "bigint") return value.toString();
    if (Array.isArray(value)) return [...value].map(plain);
    return value;
}

/**
 * Returns a snapshot of the proxy's BN254-mode state: every scalar setting, the aggregate key,
 * every node's full record and its Ed25519 mapping, the recipient records of `recipients`, and the
 * contract's token balance.  The functions are called through `abi`, which must have the
 * functions of STATE_ABI with the same signatures, as the ABI of the new implementation does.
 */
async function readState(proxy, recipients = [], abi = STATE_ABI) {
    const contract = new ethers.Contract(proxy, abi, ethers.provider);
    const state = {};
    for (const name of SCALAR_READS) state[name] = plain(await contract[name]());
    state.aggregatePubkey = plain(await contract.aggregatePubkey());
    const [ids, pubkeys] = await contract.allServiceNodeIDs();
    state.ids = plain(ids);
    state.pubkeys = plain(pubkeys);
    state.nodes = {};
    for (const id of ids) {
        const node = plain(await contract.serviceNodes(id));
        state.nodes[id] = node;
        state.nodes[id].ed25519ToServiceNodeID = plain(await contract.ed25519ToServiceNodeID(node[9]));
    }
    state.recipients = {};
    for (const recipient of recipients) state.recipients[recipient] = plain(await contract.recipients(recipient));
    const token = new ethers.Contract(state.designatedToken, ["function balanceOf(address) view returns (uint256)"], ethers.provider);
    state.tokenBalance = plain(await token.balanceOf(proxy));
    return state;
}

function addressFromSlot(value) {
    return ethers.getAddress(ethers.dataSlice(value, 12));
}

function runtimeSize(artifact) {
    return (artifact.deployedBytecode.length - 2) / 2;
}

/**
 * Checks the preconditions of upgrading `proxy` to `variant` with `signer`, and returns what the
 * upgrade needs: the ProxyAdmin, the current implementation and the artifacts' sizes.
 */
async function checkPreconditions({ proxy, variant, expectedImplementation, signer }) {
    const fqn = VARIANTS[variant];
    if (!fqn) throw new Error(`unknown VARIANT ${variant}; expected one of ${Object.keys(VARIANTS).join(", ")}`);
    const implementation = addressFromSlot(await ethers.provider.getStorage(proxy, IMPLEMENTATION_SLOT));
    const adminAddress = addressFromSlot(await ethers.provider.getStorage(proxy, ADMIN_SLOT));
    const admin = new ethers.Contract(adminAddress, PROXY_ADMIN_ABI, signer);
    const adminOwner = await admin.owner();
    const interfaceVersion = await admin.UPGRADE_INTERFACE_VERSION();
    const libraryArtifact = await hre.artifacts.readArtifact(LIBRARY);
    const implementationArtifact = await hre.artifacts.readArtifact(fqn);
    const sizes = { [LIBRARY]: runtimeSize(libraryArtifact), [fqn]: runtimeSize(implementationArtifact) };

    const failures = [];
    if (implementation !== ethers.getAddress(expectedImplementation))
        failures.push(`the proxy's implementation is ${implementation}, not the expected ${expectedImplementation}`);
    if (interfaceVersion !== PROXY_ADMIN_INTERFACE_VERSION)
        failures.push(`the ProxyAdmin's UPGRADE_INTERFACE_VERSION is ${interfaceVersion}, not ${PROXY_ADMIN_INTERFACE_VERSION}`);
    if (adminOwner !== (await signer.getAddress()))
        failures.push(`the sender ${await signer.getAddress()} does not own the ProxyAdmin, whose owner is ${adminOwner}`);
    for (const [name, size] of Object.entries(sizes))
        if (size > MAX_CODE_SIZE) failures.push(`${name} is ${size} bytes, over the ${MAX_CODE_SIZE}-byte limit`);
    if (failures.length) throw new Error("precondition failed:\n  " + failures.join("\n  "));
    return { fqn, implementation, admin, adminOwner, sizes };
}

/**
 * Upgrades `proxy` to `variant`, sending the three transactions from `signer`, and checks that
 * the implementation slot changed and that `readState` gives the same snapshot as before.
 * Returns the new addresses, the receipts and both snapshots.
 */
async function upgradeRewards({ proxy, variant, expectedImplementation, signer, recipients = [], log = console.log }) {
    const pre = await checkPreconditions({ proxy, variant, expectedImplementation, signer });
    log(`proxy ${proxy}: implementation ${pre.implementation}, ProxyAdmin ${await pre.admin.getAddress()} owned by ${pre.adminOwner}`);
    for (const [name, size] of Object.entries(pre.sizes)) log(`${name}: ${size} bytes`);
    const before = await readState(proxy, recipients);

    const library = await (await ethers.getContractFactory(LIBRARY, signer)).deploy();
    const libraryReceipt = await library.deploymentTransaction().wait();
    log(`deployed ServiceNodeRewardsLib at ${await library.getAddress()} in ${libraryReceipt.hash}, gas ${libraryReceipt.gasUsed}`);

    const factory = await ethers.getContractFactory(pre.fqn, { signer, libraries: { ServiceNodeRewardsLib: await library.getAddress() } });
    const implementation = await factory.deploy();
    const implementationReceipt = await implementation.deploymentTransaction().wait();
    log(`deployed ${variant} at ${await implementation.getAddress()} in ${implementationReceipt.hash}, gas ${implementationReceipt.gasUsed}`);

    const upgrade = await pre.admin.upgradeAndCall(proxy, await implementation.getAddress(), "0x");
    const upgradeReceipt = await upgrade.wait();
    log(`upgraded the proxy in ${upgradeReceipt.hash}, gas ${upgradeReceipt.gasUsed}`);

    const newImplementation = addressFromSlot(await ethers.provider.getStorage(proxy, IMPLEMENTATION_SLOT));
    if (newImplementation !== (await implementation.getAddress()))
        throw new Error(`postcondition failed: the implementation slot holds ${newImplementation}`);
    const after = await readState(proxy, recipients);
    if (JSON.stringify(after) !== JSON.stringify(before))
        throw new Error("postcondition failed: the state read through the new implementation differs from before");
    const upgraded = new ethers.Contract(proxy, ["function VERSION() view returns (uint256)", "function bls381Active() view returns (bool)", "function bls381KeyCount() view returns (uint256)"], ethers.provider);
    if ((await upgraded.VERSION()) !== 2n || (await upgraded.bls381Active()) || (await upgraded.bls381KeyCount()) !== 0n)
        throw new Error("postcondition failed: the new implementation is not in its initial BN254 state");
    log(`postconditions hold: implementation ${newImplementation}, ${before.ids.length} nodes and all other state unchanged`);

    return {
        library: await library.getAddress(),
        implementation: await implementation.getAddress(),
        receipts: { library: libraryReceipt, implementation: implementationReceipt, upgrade: upgradeReceipt },
        before,
        after,
    };
}

async function main() {
    const { PROXY, VARIANT, EXPECTED_IMPLEMENTATION, DRY_RUN, CONFIRM } = process.env;
    if (!PROXY || !VARIANT || !EXPECTED_IMPLEMENTATION)
        throw new Error("PROXY, VARIANT and EXPECTED_IMPLEMENTATION must be set");

    let signer;
    if (DRY_RUN === "1") {
        if (network.name !== "hardhat" || !network.config.forking?.url)
            throw new Error("DRY_RUN=1 runs only on the in-process network forked with FORK_URL");
        const adminAddress = addressFromSlot(await ethers.provider.getStorage(PROXY, ADMIN_SLOT));
        const owner = await new ethers.Contract(adminAddress, PROXY_ADMIN_ABI, ethers.provider).owner();
        await network.provider.send("hardhat_impersonateAccount", [owner]);
        await network.provider.send("hardhat_setBalance", [owner, ethers.toQuantity(ethers.parseEther("1"))]);
        signer = await ethers.getSigner(owner);
        console.log(`dry run on a fork of chain ${(await ethers.provider.getNetwork()).chainId} at block ${network.config.forking.blockNumber}, impersonating ${owner}`);
    } else {
        [signer] = await ethers.getSigners();
        if (!signer) throw new Error(`no account is configured for network ${network.name}`);
        const pre = await checkPreconditions({ proxy: PROXY, variant: VARIANT, expectedImplementation: EXPECTED_IMPLEMENTATION, signer });
        console.log(`network ${network.name} (chain ${(await ethers.provider.getNetwork()).chainId}), sender ${await signer.getAddress()}`);
        console.log(`proxy ${PROXY}: implementation ${pre.implementation}, ProxyAdmin ${await pre.admin.getAddress()}`);
        for (const [name, size] of Object.entries(pre.sizes)) console.log(`${name}: ${size} bytes`);
        console.log(`plan: deploy ServiceNodeRewardsLib; deploy ${VARIANT} linked against it; ProxyAdmin.upgradeAndCall(${PROXY}, <new implementation>, 0x)`);
        if (CONFIRM !== "1") {
            console.log("preconditions hold; set CONFIRM=1 to send these transactions");
            return;
        }
    }
    await upgradeRewards({ proxy: PROXY, variant: VARIANT, expectedImplementation: EXPECTED_IMPLEMENTATION, signer });
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { readState, checkPreconditions, upgradeRewards, plain };
