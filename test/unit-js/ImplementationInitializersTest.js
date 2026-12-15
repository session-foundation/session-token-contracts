const { expect } = require("chai");
const { ethers, network, upgrades } = require("hardhat");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const setup = require("./rewardsSetup.js");

const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const POOL = "contracts/RewardRatePool.sol:RewardRatePool";
const ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

// The implementations behind the proxies lock their initialisers when they are deployed, so that
// nobody can initialise a bare implementation and take ownership of it.
describe("Initialisers of the bare implementations", function () {
    let owner, token, rewardsFactory, poolFactory, factoryFactory;

    // Makes `owner` the ERC-1967 admin of the bare contract `contract`, so that the `initializeV2`
    // functions, which only their proxy's admin may call, fail only because the initialisers are
    // locked.
    async function makeOwnerAdmin(contract) {
        await network.provider.send("hardhat_setStorageAt", [
            await contract.getAddress(),
            ADMIN_SLOT,
            ethers.zeroPadValue(owner.address, 32),
        ]);
    }

    beforeEach(async function () {
        [owner] = await ethers.getSigners();
        token = await setup.deployToken();
        rewardsFactory = await linkedFactory(REWARDS);
        poolFactory = await ethers.getContractFactory(POOL);
        factoryFactory = await linkedFactory(FACTORY);
    });

    it("refuses to initialise a bare rewards implementation", async function () {
        const implementation = await rewardsFactory.deploy();
        await expect(implementation.initialize(...setup.initArgs(await token.getAddress(), owner.address)))
            .to.be.revertedWithCustomError(implementation, "InvalidInitialization");
        await makeOwnerAdmin(implementation);
        await expect(implementation.initializeV2(await token.getAddress(), 1n, 1n, 0))
            .to.be.revertedWithCustomError(implementation, "InvalidInitialization");
    });

    it("refuses to initialise a bare pool implementation", async function () {
        const implementation = await poolFactory.deploy();
        await expect(implementation.initialize(owner.address, await token.getAddress()))
            .to.be.revertedWithCustomError(implementation, "InvalidInitialization");
        await makeOwnerAdmin(implementation);
        await expect(implementation.initializeV2())
            .to.be.revertedWithCustomError(implementation, "InvalidInitialization");
    });

    it("refuses to initialise a bare factory implementation", async function () {
        const implementation = await factoryFactory.deploy();
        await expect(implementation.initialize(owner.address))
            .to.be.revertedWithCustomError(implementation, "InvalidInitialization");
    });

    it("still initialises proxies and prepares upgrades of them", async function () {
        const pool = await upgrades.deployProxy(poolFactory, [ethers.ZeroAddress, await token.getAddress()]);
        const rewards = await upgrades.deployProxy(
            rewardsFactory, setup.initArgs(await token.getAddress(), await pool.getAddress()), LINKED_LIBRARIES);
        const factory = await upgrades.deployProxy(factoryFactory, [await rewards.getAddress()], LINKED_LIBRARIES);
        expect(await rewards.owner()).to.equal(owner.address);
        expect(await pool.owner()).to.equal(owner.address);
        expect(await factory.owner()).to.equal(owner.address);

        for (const [proxy, contractFactory, options] of [
            [rewards, rewardsFactory, LINKED_LIBRARIES],
            [pool, poolFactory, {}],
            [factory, factoryFactory, LINKED_LIBRARIES],
        ]) {
            const implementation = await upgrades.prepareUpgrade(proxy, contractFactory, options);
            expect(await ethers.provider.getCode(implementation)).to.not.equal("0x");
        }
    });
});
