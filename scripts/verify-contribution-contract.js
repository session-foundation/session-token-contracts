// Creates one contribution contract through the deployed ServiceNodeContributionFactory and
// verifies its source on the network's block explorer.
//
// The factory creates every multi-contributor contract, so none of them is deployed from a
// verified source of its own.  The explorer shows the source of a contract, and the page that
// lets people call it, only once one contract with the same code has been verified; after that it
// matches every contract the factory creates.  This script creates that one contract through the
// real factory, so that its code is exactly the code that the factory deploys, and verifies it.
//
// The contract is registered for a node with a BLS12-381 key and an Ed25519 key that the script
// generates and then discards, with valid signatures made as a real node makes them.  The signer
// is its operator and admin, and nobody ever contributes to it, so the node is never registered.
// Once the rewards contract has a new token, a SESH contract is refused for a node that is not
// grandfathered, which a newly generated key never is, so the contract is created in the new
// token.  The script therefore needs a rewards contract that has switched to BLS12-381 signatures
// and has its new token set.
//
//   FACTORY=0x... npx hardhat run scripts/verify-contribution-contract.js --network <network>
//
// Environment:
//   FACTORY        the ServiceNodeContributionFactory proxy
//   DRY_RUN=1      simulate the factory call instead of sending it, print what would be sent and the
//                  constructor arguments, and do not call the explorer
//   SKIP_VERIFY=1  create the contract and print its constructor arguments, but do not call the
//                  explorer
//
// The script never calls the explorer on a local network (see explorer.js), whatever these say.
//
// The constructor arguments are printed, plain and ABI-encoded, so that the verification can be
// repeated by hand if the explorer call fails.

const { ethers } = require("ethers");
const { ed25519 } = require("@noble/curves/ed25519.js");
const bls = require("./bls381.js");
const { refuseLocalNetwork } = require("./explorer.js");

const FACTORY_NAME = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const CONTRIBUTION_NAME = "contracts/ServiceNodeContribution.sol:ServiceNodeContribution";

// The rewards contract functions that this script reads.
const REWARDS_ABI = [
    "function bls381Active() view returns (bool)",
    "function newToken() view returns (address)",
    "function maxContributors() view returns (uint256)",
];

/**
 * Returns the registration of a new node with freshly generated keys, signed as a node signs it
 * for `operator` on chain `chainId` with the rewards contract at `rewardsAddress`:
 *
 * - `key` is the BLS12-381 public key and `sig` its proof of possession, a signature under the
 *   registration tag of the chain ID, the rewards contract, the key, the operator and the
 *   Ed25519 public key, each as the contracts take them;
 * - `params` is the contract's ServiceNodeParams: the Ed25519 public key, the two halves of its
 *   signature of the Ed25519 public key followed by the BLS12-381 key, and a fee of 0.
 */
function makeRegistration(chainId, rewardsAddress, operator) {
    const blsSecret = bls.randomSecretKey();
    const blsPubkey = bls.publicKey(blsSecret);
    const edSecret = ed25519.utils.randomSecretKey();
    const edPubkey = ed25519.getPublicKey(edSecret);
    const edPubkeyHex = ethers.hexlify(edPubkey);

    const popMessage = ethers.solidityPacked(
        ["uint256", "address", "bytes", "address", "bytes32"],
        [chainId, rewardsAddress, bls.pubkeyBytes(blsPubkey), operator, edPubkeyHex],
    );
    const sig = bls.signatureWords(bls.sign(blsSecret, popMessage, bls.REGISTRATION_DST));

    const edSignature = ed25519.sign(ethers.getBytes(ethers.concat([edPubkey, bls.pubkeyBytes(blsPubkey)])), edSecret);
    const params = [
        BigInt(edPubkeyHex),
        BigInt(ethers.hexlify(edSignature.slice(0, 32))),
        BigInt(ethers.hexlify(edSignature.slice(32, 64))),
        0,
    ];
    return { key: bls.pubkeyWords(blsPubkey), sig, params };
}

/**
 * Creates a contribution contract in the new token through `factory`, from `signer`, for a node
 * with freshly generated keys, and returns:
 *
 * - `call`: the arguments given to the factory's `deployNewToken`;
 * - `constructorArguments`: the arguments that the factory's deployer library passed to the
 *   contract's constructor, in order, as the explorer needs them for verification;
 * - `address` and `receipt`: the created contract and the transaction, or, with `dryRun`, the
 *   address that the call would create according to a simulation, and no receipt.
 *
 * Throws if the rewards contract has not switched to BLS12-381 signatures or has no new token,
 * because the factory would then refuse the call.
 */
async function createContributionContract(factory, signer, { dryRun = false } = {}) {
    const operator = await signer.getAddress();
    const rewardsAddress = await factory.stakingRewardsContract();
    const rewards = new ethers.Contract(rewardsAddress, REWARDS_ABI, signer);
    if (!(await rewards.bls381Active()))
        throw new Error(`the rewards contract ${rewardsAddress} has not switched to BLS12-381 signatures`);
    if ((await rewards.newToken()) === ethers.ZeroAddress)
        throw new Error(`the rewards contract ${rewardsAddress} has no new token`);

    const { chainId } = await signer.provider.getNetwork();
    const { key, sig, params } = makeRegistration(chainId, rewardsAddress, operator);
    const reserved = [];
    const manualFinalize = false;
    const call = [key, sig, params, reserved, manualFinalize];
    const constructorArgs = (maxContributors) =>
        [rewardsAddress, maxContributors, key, sig, params, reserved, operator, operator, manualFinalize, true];

    const deployNewToken = factory.connect(signer).deployNewToken;
    if (dryRun) {
        const address = await deployNewToken.staticCall(...call);
        return { call, constructorArguments: constructorArgs(await rewards.maxContributors()), address, receipt: null };
    }

    const receipt = await (await deployNewToken(...call)).wait();
    const factoryAddress = await factory.getAddress();
    const created = receipt.logs
        .filter((log) => log.address === factoryAddress)
        .map((log) => factory.interface.parseLog(log))
        .find((event) => event && event.name === "NewServiceNodeContributionContractV2");
    if (!created) throw new Error(`transaction ${receipt.hash} created no contribution contract`);
    const address = created.args.contributorContract;
    const newToken = await rewards.newToken();
    if (created.args.token !== newToken)
        throw new Error(`the factory created ${address} staking ${created.args.token}, not the new token ${newToken}`);

    // The library passed the rewards contract's maxContributors at the time of the transaction,
    // which the new contract keeps.
    const contract = new ethers.Contract(address, ["function maxContributors() view returns (uint256)"], signer);
    return { call, constructorArguments: constructorArgs(await contract.maxContributors()), address, receipt };
}

/** Returns `value` with every bigint replaced by its decimal string, for printing. */
function printable(value) {
    return JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function main() {
    const hre = require("hardhat");
    const factoryAddress = process.env.FACTORY;
    if (!factoryAddress) throw new Error("FACTORY must be set to the ServiceNodeContributionFactory proxy");
    const dryRun = process.env.DRY_RUN === "1";

    const [signer] = await hre.ethers.getSigners();
    const factory = await hre.ethers.getContractAt(FACTORY_NAME, ethers.getAddress(factoryAddress), signer);
    console.log(`network ${hre.network.name}, factory ${await factory.getAddress()}, signer ${await signer.getAddress()}`);

    const result = await createContributionContract(factory, signer, { dryRun });
    const contribution = await hre.artifacts.readArtifact(CONTRIBUTION_NAME);
    const encoded = new ethers.Interface(contribution.abi).encodeDeploy(result.constructorArguments);

    console.log(`${dryRun ? "would call" : "called"} deployNewToken(key, sig, params, reserved, manualFinalize) with:`);
    console.log(JSON.stringify(printable(result.call), null, 2));
    console.log(`${dryRun ? "would create" : "created"} ${CONTRIBUTION_NAME} at ${result.address}` +
                (result.receipt ? ` in ${result.receipt.hash}` : ""));
    console.log("constructor arguments:");
    console.log(JSON.stringify(printable(result.constructorArguments), null, 2));
    console.log(`ABI-encoded constructor arguments: ${encoded.slice(2)}`);
    if (dryRun) return;
    if (process.env.SKIP_VERIFY === "1") {
        console.log("SKIP_VERIFY=1: the contract was not verified on the explorer.");
        return;
    }
    await verifyContributionContract(hre, result);
}

/**
 * Verifies the contribution contract that `createContributionContract` returned as `created` on
 * `hre`'s network's explorer.  Throws, before any request, on a local network.
 */
async function verifyContributionContract(hre, created) {
    await refuseLocalNetwork(hre);
    // The explorer has to have indexed the new contract before it can verify it.
    await hre.ethers.provider.waitForTransaction(created.receipt.hash, 5);
    await hre.run("verify:verify", {
        address: created.address,
        constructorArguments: created.constructorArguments,
        contract: CONTRIBUTION_NAME,
    });
}

if (require.main === module) {
    main()
        .then(() => process.exit(0))
        .catch((error) => {
            console.error(error);
            process.exit(1);
        });
}

module.exports = { makeRegistration, createContributionContract, verifyContributionContract };
