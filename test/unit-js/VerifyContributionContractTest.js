const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { ed25519 } = require("@noble/curves/ed25519.js");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const hre = require("hardhat");
const { createContributionContract, verifyContributionContract } = require("../../scripts/verify-contribution-contract.js");
const bls = require("../../scripts/bls381.js");
const setup = require("./rewardsSetup.js");

const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const CONTRIBUTION = "contracts/ServiceNodeContribution.sol:ServiceNodeContribution";
const FOLD_STAKE = 25_000n * 10n ** 18n;
const STATUS_WAIT_FOR_OPERATOR = 0n;

// The part of scripts/verify-contribution-contract.js that creates a contribution contract through
// the factory.  The explorer verification that the script then runs cannot be tested locally.
describe("Creating the contribution contract that the explorer verifies", function () {
    let signer, rewards, factory, foldToken;

    async function addFold() {
        foldToken = await (await ethers.getContractFactory("MockERC20")).deploy("FOLD Token", "FOLD", FOLD_STAKE);
        rewards = await upgrades.upgradeProxy(rewards, await linkedFactory(REWARDS), {
            ...LINKED_LIBRARIES,
            call: { fn: "initializeV2", args: [foldToken.target, FOLD_STAKE, FOLD_STAKE, 0] },
        });
    }

    beforeEach(async function () {
        [signer] = await ethers.getSigners();
        ({ rewards } = await setup.deployRewards());
        await setup.switchToBLS381(rewards, []);
        await (await rewards.start()).wait();
        factory = await upgrades.deployProxy(await linkedFactory(FACTORY), [rewards.target], LINKED_LIBRARIES);
    });

    it("creates an empty FOLD contract operated by the caller, with the arguments it reports", async function () {
        await addFold();
        const { address, constructorArguments, call } = await createContributionContract(factory, signer);
        expect(await factory.owns(address)).to.equal(true);
        const contract = await ethers.getContractAt(CONTRIBUTION, address);

        expect(await contract.status()).to.equal(STATUS_WAIT_FOR_OPERATOR);
        expect(await contract.totalContribution()).to.equal(0n);
        expect(await contract.contributorAddressesLength()).to.equal(0n);
        expect(await contract.operator()).to.equal(signer.address);
        expect(await contract.admin()).to.equal(signer.address);
        expect(await contract.TOKEN()).to.equal(foldToken.target);

        const [rewardsAddress, maxContributors, key, sig, params, reserved, operator, admin, manualFinalize, inFold] =
            constructorArguments;
        expect(await contract.stakingRewardsContract()).to.equal(rewardsAddress);
        expect(await contract.maxContributors()).to.equal(maxContributors);
        expect(await contract.blsPubkey()).to.deep.equal(key);
        expect(await contract.blsSignature()).to.deep.equal(sig);
        expect(await contract.serviceNodeParams()).to.deep.equal(params.map(BigInt));
        expect(await contract.getReserved()).to.deep.equal([[], [], []]);
        expect(reserved).to.deep.equal([]);
        expect(await contract.operator()).to.equal(operator);
        expect(await contract.admin()).to.equal(admin);
        expect(await contract.manualFinalize()).to.equal(manualFinalize);
        expect(await contract.inFold()).to.equal(inFold);
        expect(call).to.deep.equal([key, sig, params, reserved, manualFinalize]);

        // The factory checked the proof of possession when it created the contract; the Ed25519
        // signature is checked only by the network, so it is checked here.
        const ed25519Pubkey = ethers.getBytes(ethers.toBeHex(params[0], 32));
        const edSignature = ethers.getBytes(ethers.concat([ethers.toBeHex(params[1], 32), ethers.toBeHex(params[2], 32)]));
        const message = ethers.getBytes(ethers.concat([ed25519Pubkey, ...key]));
        expect(ed25519.verify(edSignature, message, ed25519Pubkey)).to.equal(true);
        expect(params[3]).to.equal(0);
    });

    it("only simulates the call in a dry run", async function () {
        await addFold();
        const { address, receipt } = await createContributionContract(factory, signer, { dryRun: true });
        expect(receipt).to.equal(null);
        expect(await ethers.provider.getCode(address)).to.equal("0x");
        expect(await factory.owns(address)).to.equal(false);
    });

    it("refuses to verify on a local network", async function () {
        await addFold();
        const created = await createContributionContract(factory, signer);
        await expect(verifyContributionContract(hre, created)).to.be.rejectedWith("refusing to verify on network hardhat");
    });

    it("refuses a rewards contract without FOLD", async function () {
        await expect(createContributionContract(factory, signer)).to.be.rejectedWith("has no FOLD token");
    });
});
