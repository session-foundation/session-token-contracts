const { expect } = require("chai");
const { ethers, upgrades, artifacts, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { deployLinkedLibraries } = require("../../scripts/linking");
const { readConfig, checkPreconditions, prepareUpgrades, verifyAll, rehearseUpgrade, checkManifestIsolation, prefetchForkState,
        OLD_REWARDS_ABI, OLD_POOL_ABI, OLD_FACTORY_ABI } = require("../../scripts/deploy-implementations.js");
const prefetch = require("../../scripts/fork-prefetch.js");
const http = require("http");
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

/**
 * Deploys proxies of the deployed (legacy) rewards contract, pool and factory, owned by the first
 * signer, with FOLD and a swap, and returns them with the configuration of their upgrade.
 */
async function deployLegacy() {
    const [owner] = await ethers.getSigners();
    const token = await setup.deployToken();
    const pool = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_POOL), [owner.address, token.target]);
    const rewards = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_REWARDS),
                                               setup.initArgs(token.target, pool.target));
    await (await pool.setBeneficiary(rewards.target)).wait();
    const factory = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_FACTORY), [rewards.target]);
    const foldToken = await (await ethers.getContractFactory("MockERC20")).deploy("FOLD Token", "FOLD", 10n ** 24n);
    const swap = await (await ethers.getContractFactory("MockTokenSwap")).deploy(token.target, foldToken.target, 1, 4);
    const config = {
        rewardsProxy: rewards.target,
        factoryProxy: factory.target,
        foldToken: foldToken.target,
        requirement: 25_000n,
        claimThreshold: 250_000n,
        poolRate: 151n,
        cutoff: 1_000_000n,
        swap: swap.target,
    };
    return { owner, token, pool, rewards, factory, foldToken, swap, config };
}

// The deployments and the owner's transactions of scripts/deploy-implementations.js, for proxies
// that run the deployed (legacy) rewards contract, pool and factory, prepared by an account that
// owns none of them.  The explorer verification itself cannot run on a local network.
describe("Preparing the upgrade of the deployed implementations", function () {
    this.timeout(0);
    let owner, deployer, token, pool, rewards, factory, foldToken, swap, plan;

    before(async function () {
        let config;
        ({ owner, token, pool, rewards, factory, foldToken, swap, config } = await deployLegacy());
        deployer = (await ethers.getSigners())[3];
        plan = await prepareUpgrades({ ...config, deployer });
    });

    it("deploys the libraries and the implementations that link them", async function () {
        expect(plan.owner).to.equal(owner.address);
        expect(plan.preconditions.proxies.rewards.implementation)
            .to.equal(await upgrades.erc1967.getImplementationAddress(rewards.target));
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

        for (const transaction of plan.transactions) {
            expect(transaction.from).to.equal(owner.address);
            await (await owner.sendTransaction({ to: transaction.to, data: transaction.data })).wait();
        }
        expect(await upgrades.erc1967.getImplementationAddress(rewards.target)).to.equal(plan.implementations.rewards);
        expect(await upgrades.erc1967.getImplementationAddress(pool.target)).to.equal(plan.implementations.pool);
        expect(await upgrades.erc1967.getImplementationAddress(factory.target)).to.equal(plan.implementations.factory);
        const upgraded = await ethers.getContractAt(REWARDS, rewards.target);
        expect(await upgraded.foldToken()).to.equal(foldToken.target);
        expect(await upgraded.foldStakingRequirement()).to.equal(25_000n);
        expect(await upgraded.grandfatherCutoff()).to.equal(1_000_000n);
        expect(await upgraded.seshSwap()).to.equal(swap.target);
        const upgradedPool = await ethers.getContractAt(POOL, pool.target);
        expect(await upgradedPool.currencies()).to.deep.equal([token.target, foldToken.target]);
        const [seshRate] = await upgradedPool.currencyInfo(token.target);
        expect(seshRate).to.equal(0n);
    });

    it("reports every failed verification without stopping", async function () {
        const tried = [];
        const failing = async (args) => {
            tried.push(args.address);
            throw new Error(`no explorer for ${args.address}`);
        };
        const failed = await verifyAll(plan.verifications, failing);
        expect(tried).to.deep.equal(plan.verifications.map((v) => v.address));
        expect(failed.map((f) => f.address)).to.deep.equal(plan.verifications.map((v) => v.address));
        for (const f of failed) expect(f.error).to.equal(`no explorer for ${f.address}`);
    });

    it("refuses to verify anything on a local network", async function () {
        await expect(verifyAll(plan.verifications)).to.be.rejectedWith("refusing to verify on network hardhat");
    });
});

// The checks that both the real run and the dry run make before deploying anything.  Each refusal
// is checked to come before any deployment by the deployer's transaction count.
describe("Checking the upgrade's preconditions", function () {
    this.timeout(0);
    let owner, other, deployer, deployed, config;

    beforeEach(async function () {
        [owner, other, , deployer] = await ethers.getSigners();
        deployed = await deployLegacy();
        config = { ...deployed.config, deployer };
    });

    /** Expects `prepareUpgrades(config)` to fail with `message` without sending a transaction. */
    async function expectRefusal(config, message) {
        const nonce = await ethers.provider.getTransactionCount(deployer.address);
        await expect(prepareUpgrades(config)).to.be.rejectedWith(message);
        expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    }

    it("pass for the deployed contracts, read by an account that owns none of them", async function () {
        const checked = await checkPreconditions(config);
        expect(checked.owner).to.equal(owner.address);
        expect(checked.poolProxy).to.equal(deployed.pool.target);
        for (const name of ["rewards", "pool", "factory"]) {
            expect(checked.proxies[name].version).to.equal(1n);
            expect(checked.proxies[name].initializedVersion).to.equal(1n);
            expect(checked.proxies[name].proxyAdminOwner).to.equal(owner.address);
        }
    });

    it("refuse a proxy that already runs the upgraded implementation", async function () {
        const plan = await prepareUpgrades(config);
        await (await owner.sendTransaction({ to: plan.transactions[0].to, data: plan.transactions[0].data })).wait();
        await expectRefusal(config, "the rewards proxy runs VERSION 2, not 1: it has already been upgraded");
        await expectRefusal(config, "the rewards proxy's initialised version is 2, not 1, so initializeV2 cannot run");
    });

    it("refuse a proxy that does not run the expected implementation", async function () {
        const pool = await upgrades.erc1967.getImplementationAddress(deployed.pool.target);
        await expectRefusal({ ...config, expected: { rewards: pool } }, "the rewards proxy's implementation is");
        const rewards = await upgrades.erc1967.getImplementationAddress(deployed.rewards.target);
        const checked = await checkPreconditions({ ...config, expected: { rewards } });
        expect(checked.proxies.rewards.implementation).to.equal(rewards);
    });

    it("refuse addresses that are not the contracts that they should be", async function () {
        await expectRefusal({ ...config, factoryProxy: deployed.rewards.target }, "the factory proxy");
        await expectRefusal({ ...config, rewardsProxy: deployed.pool.target }, "the rewards proxy");
        await expectRefusal({ ...config, rewardsProxy: other.address }, "the rewards proxy");
        await expectRefusal({ ...config, foldToken: other.address }, `FOLD_TOKEN ${other.address} is not a contract`);

        const otherRewards = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_REWARDS),
                                                        setup.initArgs(deployed.token.target, deployed.pool.target));
        await expectRefusal({ ...config, rewardsProxy: otherRewards.target },
                            `the factory's stakingRewardsContract is ${deployed.rewards.target}, not the rewards proxy`);
    });

    it("refuse contracts that do not all have the same owner", async function () {
        await (await deployed.pool.transferOwnership(other.address)).wait();
        await (await deployed.pool.connect(other).acceptOwnership()).wait();
        await expectRefusal(config, `owned by ${owner.address}, ${other.address}, not by one owner`);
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
    let owner, recipient, other, token, foldToken, pool, rewards, factory, nodes, config;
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

        // A pool that has paid out, and holds some FOLD.
        foldToken = await (await ethers.getContractFactory("MockERC20")).deploy("FOLD Token", "FOLD", 10n ** 24n);
        await (await token.transfer(pool.target, 1_000_000_000_000n)).wait();
        await (await foldToken.transfer(pool.target, 10n ** 20n)).wait();
        await time.increase(30 * 24 * 60 * 60);
        await (await pool.payoutReleased()).wait();
        await time.increase(24 * 60 * 60);

        config = {
            rewardsProxy: rewards.target,
            factoryProxy: factory.target,
            foldToken: foldToken.target,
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
        expect(report.balances.released.fold).to.not.equal(0n);
        expect(report.gas.transactions.map((t) => t.description.split(":")[0].split("(")[0])).to.deep.equal([
            "ServiceNodeRewards", "RewardRatePool", "ServiceNodeContributionFactory",
            "RewardRatePool.addCurrency", "RewardRatePool.setPayoutRate", "ServiceNodeRewards.setSeshSwap",
        ]);
        expect(Object.keys(report.gas.deployments)).to.have.length(5);
        const accounts = (await ethers.getSigners()).map((s) => s.address);
        expect(accounts).to.not.include(report.deployer);
    });

    it("copies every slot that the snapshot reads, and detects a copied slot that differs from the chain", async function () {
        // The local network stands in for the remote one: the copy reads it at a block and writes
        // the same values back.
        const remote = async (requests) => {
            const results = [];
            for (const { method, params } of requests) results.push(await network.provider.send(method, params));
            return results;
        };
        const block = await ethers.provider.getBlockNumber();
        const recipients = [recipient.address, other.address];
        const copy = await prefetchForkState(config, recipients, { remote, block, provider: network.provider, log: quiet });
        expect(copy.method).to.equal("eth_call with a state override");
        expect(copy.checked).to.be.greaterThan(100);
        const copied = new Set(copy.slots.map((e) => `${e.address}:${ethers.toBeHex(e.slot, 32).slice(2)}`));

        // Every slot that the rehearsal's snapshot reads, found by tracing its calls.
        const calls = [];
        const getters = (abi) => abi.map((f) => ethers.FunctionFragment.from(f)).filter((f) => f.inputs.length === 0);
        for (const [address, abi] of [[rewards.target, OLD_REWARDS_ABI], [pool.target, OLD_POOL_ABI], [factory.target, OLD_FACTORY_ABI]]) {
            const iface = new ethers.Interface(abi);
            for (const f of getters(abi)) calls.push([address, iface.encodeFunctionData(f)]);
        }
        const iface = new ethers.Interface(OLD_REWARDS_ABI);
        for (const node of nodes) {
            const record = await rewards.serviceNodes(node.id);
            calls.push([rewards.target, iface.encodeFunctionData("serviceNodes", [node.id])]);
            calls.push([rewards.target, iface.encodeFunctionData("ed25519ToServiceNodeID", [record.ed25519Pubkey])]);
            calls.push([rewards.target, iface.encodeFunctionData("serviceNodeIDs",
                [ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [record.blsPubkey.X, record.blsPubkey.Y])])]);
        }
        for (const r of recipients) calls.push([rewards.target, iface.encodeFunctionData("recipients", [r])]);
        let traced = 0;
        for (const [to, data] of calls) {
            const trace = await network.provider.send("debug_traceCall", [{ to, data }, "latest", {}]);
            for (const step of trace.structLogs)
                for (const key of Object.keys(step.storage ?? {})) {
                    traced += 1;
                    expect(copied.has(`${to}:${key}`), `${to} slot ${key}`).to.equal(true);
                }
        }
        expect(traced).to.be.greaterThan(1000);

        // A new block, so that the tampered value is newer than the block the copy was read at.
        await network.provider.send("evm_mine");
        const entry = copy.slots.find((e) => e.address === rewards.target && e.value !== ethers.ZeroHash);
        await network.provider.send("hardhat_setStorageAt", [entry.address, ethers.toQuantity(entry.slot), ethers.toBeHex(12345, 32)]);
        await expect(prefetch.verifySample(network.provider, remote, block, [entry], 1)).to.be.rejectedWith("differs from the chain");
    });

    it("reads the same values with a state override as with eth_getStorageAt, and falls back to it", async function () {
        const remote = async (requests) => {
            const results = [];
            for (const { method, params } of requests) results.push(await network.provider.send(method, params));
            return results;
        };
        const block = await ethers.provider.getBlockNumber();
        const byOverride = await prefetchForkState(config, [recipient.address], { remote, block, provider: network.provider, log: quiet });
        const plainSlots = await prefetch.readSlots(remote, block, byOverride.slots);
        expect(byOverride.slots.map((e) => e.value)).to.deep.equal(plainSlots.map((e) => e.value));

        // An endpoint that refuses state overrides
        const noOverrides = async (requests) => {
            if (requests.some((r) => r.method === "eth_call" && r.params.length > 2)) throw new Error("state overrides are not supported");
            return remote(requests);
        };
        const fallback = await prefetchForkState(config, [recipient.address], { remote: noOverrides, block, provider: network.provider, log: quiet });
        expect(fallback.method).to.equal("eth_getStorageAt");
        expect(fallback.slots.map((e) => e.value)).to.deep.equal(byOverride.slots.map((e) => e.value));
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
        await expect(rehearseUpgrade({ ...config, expected }, { log: quiet })).to.be.rejectedWith("not the expected");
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

describe("The upgrade's settings", function () {
    const SETTINGS = {
        SN_REWARDS: "0x" + "11".repeat(20), FACTORY: "0x" + "22".repeat(20), FOLD_TOKEN: "0x" + "33".repeat(20),
        FOLD_STAKING_REQUIREMENT: "1", FOLD_CLAIM_THRESHOLD: "2", FOLD_POOL_RATE: "3", SESH_SWAP: "0x" + "44".repeat(20),
    };
    let saved;

    beforeEach(function () {
        saved = { ...process.env };
        Object.assign(process.env, SETTINGS);
        delete process.env.GRANDFATHER_CUTOFF;
    });

    afterEach(function () {
        for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
        Object.assign(process.env, saved);
    });

    it("require the grandfather cutoff on a network other than Arbitrum One", async function () {
        await expect(readConfig()).to.be.rejectedWith("GRANDFATHER_CUTOFF must be set");
        process.env.GRANDFATHER_CUTOFF = "1234";
        expect((await readConfig()).cutoff).to.equal(1234n);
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

describe("Batched reads from a remote endpoint", function () {
    let server, url, replies;

    before(async function () {
        server = http.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
                const [status, reply] = replies.shift();
                response.writeHead(status, { "Content-Type": "application/json" });
                response.end(typeof reply === "function" ? JSON.stringify(reply(JSON.parse(body))) : reply);
            });
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${server.address().port}`;
    });

    after(() => server.close());

    const echo = (requests) => requests.map((r) => ({ jsonrpc: "2.0", id: r.id, result: r.params[1] }));

    it("retries after rate limiting and returns the results in order", async function () {
        replies = [[429, "{}"], [200, (b) => b.map((r) => ({ jsonrpc: "2.0", id: r.id, error: { code: -32005, message: "rate limit" } }))], [200, echo]];
        const batch = prefetch.remoteBatch(url);
        const results = await batch([0, 1, 2].map((i) => ({ method: "eth_getStorageAt", params: ["0x01", `0x${i}`, "0x1"] })));
        expect(results).to.deep.equal(["0x0", "0x1", "0x2"]);
        expect(replies).to.deep.equal([]);
    });

    it("fails on an error that is not rate limiting, such as missing state", async function () {
        replies = [[200, (b) => b.map((r) => ({ jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "missing trie node" } }))]];
        const batch = prefetch.remoteBatch(url);
        await expect(batch([{ method: "eth_getStorageAt", params: ["0x01", "0x0", "0x1"] }])).to.be.rejectedWith("missing trie node");
    });
});
