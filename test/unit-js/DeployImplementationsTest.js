const { expect } = require("chai");
const { ethers, upgrades, artifacts, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { deployLinkedLibraries } = require("../../scripts/linking");
const { prepareUpgrades, verifyAll, rehearseUpgrade, checkManifestIsolation } =
    require("../../scripts/deploy-implementations.js");
const setup = require("./rewardsSetup.js");
const bn254 = require("./bn254.js");

const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";
const LEGACY_FACTORY = "contracts/test/legacy/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const REWARDS_LIB = "contracts/libraries/ServiceNodeRewardsLib.sol:ServiceNodeRewardsLib";
const DEPLOYER_LIB = "contracts/ServiceNodeContributionDeployer.sol:ServiceNodeContributionDeployer";
const POOL = "contracts/RewardRatePool.sol:RewardRatePool";
const LEGACY_POOL = "contracts/test/legacy/RewardRatePool.sol:RewardRatePool";
const LEGACY_UPDATE = "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])";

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

/** Returns the SHA-256 of every tracked file under .openzeppelin, by path. */
function trackedManifests() {
    const files = execFileSync("git", ["ls-files", ".openzeppelin"], { encoding: "utf8" }).split("\n").filter(Boolean);
    return Object.fromEntries(files.map((file) =>
        [file, crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")]));
}

// The dry run of scripts/deploy-implementations.js, against proxies of the deployed (legacy)
// rewards contract, pool and factory with nodes, reward recipients, claims and pool payouts, on
// the in-process network.  The script's main() and its refusal to run off a fork are not tested.
describe("Rehearsing the upgrade", function () {
    this.timeout(0);
    let owner, recipient, other, token, newToken, pool, rewards, factory, nodes, config;
    const quiet = () => {};

    beforeEach(async function () {
        [owner, recipient, other] = await ethers.getSigners();
        token = await setup.deployToken();
        pool = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_POOL), [owner.address, token.target]);
        rewards = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_REWARDS),
                                             setup.initArgs(token.target, pool.target));
        await (await pool.setBeneficiary(rewards.target)).wait();
        factory = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_FACTORY), [rewards.target]);
        nodes = await setup.seedNodes(rewards, owner.address, [0, 1, 2, 3, 4]);
        await (await rewards.start()).wait();
        await (await token.transfer(rewards.target, 6n * setup.STAKING_REQUIREMENT)).wait();

        // Two recipients with signed rewards, one of whom has claimed some.
        const hasher = await setup.bn254Hasher();
        for (const [who, amount] of [[recipient, 5_000_000n], [other, 7_000_000n]]) {
            const message = await bn254.rewardMessage(rewards, who.address, amount);
            const signature = await bn254.sign(hasher, rewards, nodes.map((n) => n.bn254Sk), message);
            await (await rewards[LEGACY_UPDATE](who.address, amount, signature, [])).wait();
        }
        await (await rewards.connect(recipient)["claimRewards()"]()).wait();

        // A pool that has paid out, and holds some of the new token.
        newToken = await (await ethers.getContractFactory("MockERC20")).deploy("New Token", "NEW", 10n ** 24n);
        await (await token.transfer(pool.target, 1_000_000_000_000n)).wait();
        await (await newToken.transfer(pool.target, 10n ** 20n)).wait();
        await time.increase(30 * 24 * 60 * 60);
        await (await pool.payoutReleased()).wait();
        await time.increase(24 * 60 * 60);

        config = {
            rewardsProxy: rewards.target,
            factoryProxy: factory.target,
            newToken: newToken.target,
            requirement: 25_000n,
            claimThreshold: 250_000n,
            poolRate: 151n,
            cutoff: BigInt(await time.latest()),
            swap: "mock",
        };
    });

    it("passes for a correct upgrade, from a new deployer, leaving .openzeppelin alone", async function () {
        expect(await rewards.currentClaimTotal()).to.not.equal(0n);
        expect(await pool.totalPaidOut()).to.not.equal(0n);
        const manifests = trackedManifests();
        const report = await rehearseUpgrade(config, { recipients: [recipient.address, other.address], log: quiet });
        expect(trackedManifests()).to.deep.equal(manifests);
        expect(report.checks.filter((c) => !c.ok)).to.deep.equal([]);
        expect(report.nodes).to.equal(5);
        expect(report.balances.released.sesh).to.not.equal(0n);
        expect(report.balances.released.newToken).to.not.equal(0n);
        expect(report.gas.transactions.map((t) => t.description.split(":")[0].split("(")[0])).to.deep.equal([
            "ServiceNodeRewards", "RewardRatePool", "ServiceNodeContributionFactory",
            "RewardRatePool.addCurrency", "RewardRatePool.setPayoutRate", "ServiceNodeRewards.setSeshSwap",
        ]);
        expect(Object.keys(report.gas.deployments)).to.have.length(5);
        const accounts = (await ethers.getSigners()).map((s) => s.address);
        expect(accounts).to.not.include(report.deployer);
    });

    it("fails when a node record differs after the upgrade", async function () {
        const id = nodes[2].id;
        const afterExecute = async () => {
            const upgraded = await ethers.getContractAt(REWARDS, rewards.target);
            await (await upgraded.initiateExitBLSPublicKey(id)).wait();
        };
        await expect(rehearseUpgrade(config, { afterExecute, log: quiet })).to.be.rejectedWith(`node ${id} record`);
    });

    it("fails when a proxy does not run the expected implementation", async function () {
        const expected = { pool: await upgrades.erc1967.getImplementationAddress(rewards.target) };
        await expect(rehearseUpgrade(config, { expected, log: quiet })).to.be.rejectedWith("not the expected");
    });

    it("refuses a deployer that has a balance", async function () {
        const deployer = ethers.Wallet.createRandom().connect(ethers.provider);
        await network.provider.send("hardhat_setBalance", [deployer.address, ethers.toQuantity(1n)]);
        await expect(rehearseUpgrade(config, { deployer, log: quiet })).to.be.rejectedWith("has balance 1 and 0 transactions");
    });

    it("refuses a deployer that has sent a transaction", async function () {
        const deployer = ethers.Wallet.createRandom().connect(ethers.provider);
        await network.provider.send("hardhat_setBalance", [deployer.address, ethers.toQuantity(ethers.parseEther("1"))]);
        await (await deployer.sendTransaction({ to: deployer.address, value: 0 })).wait();
        await network.provider.send("hardhat_setBalance", [deployer.address, "0x0"]);
        await expect(rehearseUpgrade(config, { deployer, log: quiet })).to.be.rejectedWith("has balance 0 and 1 transactions");
    });
});

describe("The dry run's manifests", function () {
    it("are outside .openzeppelin on the local network", async function () {
        const { file } = await checkManifestIsolation();
        expect(path.resolve(file).startsWith(path.resolve(".openzeppelin"))).to.equal(false);
    });

    it("are a temporary copy of .openzeppelin when the script runs with DRY_RUN=1", function () {
        // A separate process loads the script as `hardhat run` does, and reports where the upgrades
        // plugin keeps the manifest of a forked network (Arbitrum One's chain ID).
        const hardhat = path.dirname(require.resolve("hardhat/package.json"));
        const plugin = path.dirname(require.resolve("@openzeppelin/hardhat-upgrades/package.json"));
        const code = `
            require("./scripts/deploy-implementations.js");
            const { Manifest } = require(require.resolve("@openzeppelin/upgrades-core", { paths: [${JSON.stringify(plugin)}] }));
            const manifest = new Manifest(42161);
            console.log(JSON.stringify({ dir: manifest.dir, file: manifest.file, copy: process.env.MANIFEST_DEFAULT_DIR }));`;
        const env = { ...process.env, DRY_RUN: "1" };
        delete env.MANIFEST_DEFAULT_DIR;
        const output = execFileSync(process.execPath, ["--require", path.join(hardhat, "register"), "-e", code],
                                    { env, encoding: "utf8" });
        const { dir, file, copy } = JSON.parse(output.trim().split("\n").pop());
        try {
            expect(dir).to.equal(copy);
            expect(path.resolve(file).startsWith(path.resolve(".openzeppelin"))).to.equal(false);
            for (const [tracked, hash] of Object.entries(trackedManifests())) {
                const copied = path.join(copy, path.basename(tracked));
                expect(crypto.createHash("sha256").update(fs.readFileSync(copied)).digest("hex")).to.equal(hash);
            }
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    });
});
