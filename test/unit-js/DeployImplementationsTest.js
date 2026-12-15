const { expect } = require("chai");
const { ethers, upgrades, artifacts } = require("hardhat");
const { deployLinkedLibraries } = require("../../scripts/linking");
const { prepareUpgrades, verifyAll } = require("../../scripts/deploy-implementations.js");
const setup = require("./rewardsSetup.js");

const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";
const LEGACY_FACTORY = "contracts/test/legacy/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const REWARDS_LIB = "contracts/libraries/ServiceNodeRewardsLib.sol:ServiceNodeRewardsLib";
const DEPLOYER_LIB = "contracts/ServiceNodeContributionDeployer.sol:ServiceNodeContributionDeployer";
const POOL = "contracts/RewardRatePool.sol:RewardRatePool";

/** Returns whether the deployed code at `address` contains the 20 bytes of `library`. */
async function links(address, library) {
    return (await ethers.provider.getCode(address)).includes(library.slice(2).toLowerCase());
}

describe("Linked libraries", function () {
    it("deploys every library a contract links and returns them by fully qualified name", async function () {
        const rewardsLibraries = await deployLinkedLibraries(REWARDS);
        expect(Object.keys(rewardsLibraries)).to.deep.equal([REWARDS_LIB]);
        const factoryLibraries = await deployLinkedLibraries(FACTORY);
        expect(Object.keys(factoryLibraries)).to.deep.equal([DEPLOYER_LIB]);
        // A deployed library's code starts with PUSH20 of its own address, which is zero in the
        // artifact.
        for (const [name, address] of Object.entries({ ...rewardsLibraries, ...factoryLibraries })) {
            const { deployedBytecode } = await artifacts.readArtifact(name);
            const expected = "0x73" + address.slice(2).toLowerCase() + deployedBytecode.slice(4 + 40);
            expect(await ethers.provider.getCode(address)).to.equal(expected);
        }
        expect(await deployLinkedLibraries(POOL)).to.deep.equal({});
    });
});

// The deployments and the owner's transactions of scripts/deploy-implementations.js, for proxies
// that run the deployed (legacy) rewards contract and factory.  The explorer verification itself
// cannot run on a local network.
describe("Preparing the upgrade of the deployed implementations", function () {
    this.timeout(0);
    let owner, token, pool, rewards, factory, newToken, swap, plan;

    before(async function () {
        [owner] = await ethers.getSigners();
        token = await setup.deployToken();
        pool = await setup.deployPool(token);
        rewards = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_REWARDS),
                                             setup.initArgs(token.target, pool.target));
        await (await pool.setBeneficiary(rewards.target)).wait();
        factory = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_FACTORY), [rewards.target]);
        newToken = await (await ethers.getContractFactory("MockERC20")).deploy("New Token", "NEW", 10n ** 24n);
        swap = await (await ethers.getContractFactory("MockTokenSwap")).deploy(token.target, newToken.target, 1, 4);
        plan = await prepareUpgrades({
            rewardsProxy: rewards.target,
            factoryProxy: factory.target,
            newToken: newToken.target,
            requirement: 25_000n,
            claimThreshold: 250_000n,
            poolRate: 151n,
            cutoff: 1_000_000n,
            swap: swap.target,
        });
    });

    it("deploys the libraries and the implementations that link them", async function () {
        expect(plan.owner).to.equal(owner.address);
        expect(Object.keys(plan.libraries)).to.deep.equal([REWARDS_LIB, DEPLOYER_LIB]);
        for (const address of [...Object.values(plan.libraries), ...Object.values(plan.implementations)])
            expect(await ethers.provider.getCode(address)).to.not.equal("0x");
        expect(await links(plan.implementations.rewards, plan.libraries[REWARDS_LIB])).to.equal(true);
        expect(await links(plan.implementations.factory, plan.libraries[DEPLOYER_LIB])).to.equal(true);
    });

    it("lists each library and implementation for verification, with the libraries it links", async function () {
        expect(plan.verifications).to.deep.equal([
            { address: plan.libraries[REWARDS_LIB], contract: REWARDS_LIB, libraries: {}, constructorArguments: [] },
            { address: plan.libraries[DEPLOYER_LIB], contract: DEPLOYER_LIB, libraries: {}, constructorArguments: [] },
            { address: plan.implementations.rewards, contract: REWARDS,
              libraries: { [REWARDS_LIB]: plan.libraries[REWARDS_LIB] }, constructorArguments: [] },
            { address: plan.implementations.pool, contract: POOL, libraries: {}, constructorArguments: [] },
            { address: plan.implementations.factory, contract: FACTORY,
              libraries: { [DEPLOYER_LIB]: plan.libraries[DEPLOYER_LIB] }, constructorArguments: [] },
        ]);
    });

    it("gives the owner transactions that upgrade and configure the contracts", async function () {
        const admin = new ethers.Interface(["function upgradeAndCall(address proxy, address implementation, bytes data)"]);
        const upgrade = plan.transactions[1];
        expect(upgrade.to).to.equal(await upgrades.erc1967.getAdminAddress(pool.target));
        const [proxy, implementation] = admin.decodeFunctionData("upgradeAndCall", upgrade.data);
        expect([proxy, implementation]).to.deep.equal([pool.target, plan.implementations.pool]);

        // The test's pool already runs the current RewardRatePool, whose initializeV2 has nothing
        // to move, so the pool's upgrade is checked above but not executed.
        for (const [i, transaction] of plan.transactions.entries()) {
            if (i === 1) continue;
            await (await owner.sendTransaction({ to: transaction.to, data: transaction.data })).wait();
        }
        expect(await upgrades.erc1967.getImplementationAddress(rewards.target)).to.equal(plan.implementations.rewards);
        expect(await upgrades.erc1967.getImplementationAddress(factory.target)).to.equal(plan.implementations.factory);
        const upgraded = await ethers.getContractAt(REWARDS, rewards.target);
        expect(await upgraded.newToken()).to.equal(newToken.target);
        expect(await upgraded.newTokenStakingRequirement()).to.equal(25_000n);
        expect(await upgraded.grandfatherCutoff()).to.equal(1_000_000n);
        expect(await upgraded.seshSwap()).to.equal(swap.target);
        expect(await pool.currencies()).to.deep.equal([token.target, newToken.target]);
        const [seshRate] = await pool.currencyInfo(token.target);
        expect(seshRate).to.equal(0n);
    });

    it("reports every failed verification without stopping", async function () {
        // The local network has no explorer, so each verification fails.
        const failed = await verifyAll(plan.verifications);
        expect(failed.map((f) => f.address)).to.deep.equal(plan.verifications.map((v) => v.address));
        for (const f of failed) expect(f.error).to.be.a("string").and.not.equal("");
    });
});
