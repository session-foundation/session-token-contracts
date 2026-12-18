const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { prepareUpgrades } = require("../../scripts/deploy-implementations.js");
const fs = require("fs");
const { buildSeeds, formatList, loadSnapshot, loadKeyList, STAKED } = require("../../scripts/grandfather-seeds.js");
const { MAINNET, grandfatherCutoff } = require("../../scripts/mainnet.js");
const { nodeMap: mapFromOxend } = require("../../scripts/grandfather-map.js");
const bn254 = require("./bn254.js");
const setup = require("./rewardsSetup.js");

const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";
const LEGACY_POOL = "contracts/test/legacy/RewardRatePool.sol:RewardRatePool";
const LEGACY_FACTORY = "contracts/test/legacy/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const BN254_ADD =
    "addBLSPublicKey((uint256,uint256),(uint256,uint256,uint256,uint256),(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
const BN254_EXIT = "exitBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";
const BN254_LIQUIDATE =
    "liquidateBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";
const HOUR = 3600;
const DAY = 24 * HOUR;
const FOLD_STAKE = 25_000n * 10n ** 18n;
// The grandfather window that the upgrade sets
const WINDOW = 45 * DAY;

/** Sends JSON-RPC requests to the in-process network, as the script sends them to an endpoint. */
const remote = (requests) => Promise.all(requests.map(({ method, params }) => network.provider.send(method, params)));

// The script's seeds are checked against the contract's own records: one deployment of the
// deployed contracts lives through a history from the cutoff on, is then upgraded and seeded from
// the script's output, and a second one lives through the same history after being upgraded at
// the cutoff.  The grandfather entries of the two must be the same.
describe("Grandfather seeds", function () {
    this.timeout(0);
    let owner, operator, recipient;
    let token, fold, pool, rewards, factory, swap, hasher, cutoff, snapshotId;
    let current;  // the nodes in the contract, which sign for the network

    const nodes = Array.from({ length: 10 }, (_, i) => setup.testNode(i));
    const solo = (address, beneficiary) =>
        [{ staker: { addr: address, beneficiary }, stakedAmount: setup.STAKING_REQUIREMENT }];

    async function register(node, contributors) {
        const pop = await bn254.proofOfPossession(hasher, rewards, node.bn254Sk, owner.address, node.ed25519);
        const tx = await rewards[BN254_ADD](bn254.pubkey(node.bn254Sk), pop, [node.ed25519, 1, 2, 0], contributors);
        current.push(node);
        return tx;
    }

    async function remove(node, liquidate, timestamp) {
        const tag = liquidate ? await rewards.liquidateTag() : await rewards.exitTag();
        const signature = await bn254.sign(hasher, rewards, current.map((n) => n.bn254Sk),
                                           bn254.removalMessage(tag, node.bn254Sk, timestamp));
        current = current.filter((n) => n !== node);
        return rewards[liquidate ? BN254_LIQUIDATE : BN254_EXIT](bn254.pubkey(node.bn254Sk), timestamp, signature, []);
    }

    // Returns the node map of the contract's nodes, one line per node, as grandfather-map.js writes
    // it from oxend's node list, with a comment and a blank line as a published map may have.
    async function nodeMap() {
        const [ids] = await rewards.allServiceNodeIDs();
        const lines = ["# nodes at the cutoff", ""];
        for (const id of ids) {
            const sn = await rewards.serviceNodes(id);
            lines.push([ethers.toBeHex(sn.blsPubkey.X, 32).slice(2) + ethers.toBeHex(sn.blsPubkey.Y, 32).slice(2),
                        ethers.toBeHex(sn.ed25519Pubkey, 32).slice(2), sn.contributors[0].staker.beneficiary].join(" "));
        }
        return lines.join("\n") + "\n";
    }

    /** Returns the line of `map` for `node`. */
    const lineOf = (map, node) => map.split("\n").find((line) => line.split(" ")[1] === ethers.toBeHex(node.ed25519, 32).slice(2));

    async function upgrade() {
        const plan = await prepareUpgrades({
            rewardsProxy: rewards.target, factoryProxy: factory.target, foldToken: fold.target,
            requirement: FOLD_STAKE, claimThreshold: FOLD_STAKE, poolRate: 151n, cutoff: BigInt(cutoff), swap: swap.target,
        });
        for (const tx of plan.transactions) await (await owner.sendTransaction({ to: tx.to, data: tx.data })).wait();
        rewards = await ethers.getContractAt("contracts/ServiceNodeRewards.sol:ServiceNodeRewards", rewards.target);
    }

    // The history after the cutoff, in seconds after it.  `refused` marks the registrations that a
    // contract upgraded at the cutoff refuses, because the node is not grandfathered for them.
    const history = [
        { at: 1 * HOUR, exit: 2 },                                    // not back; its window ends before the upgrade
        { at: 2 * HOUR, exit: 5 },
        { at: 3 * HOUR, liquidate: 4 },
        { at: 4 * HOUR, exit: 3 },
        { at: 5 * HOUR, exit: 6 },
        { at: 6 * HOUR, exit: 8 },
        { at: 7 * HOUR, register: 7, beneficiary: "owner", refused: true },     // a new node
        { at: 1 * DAY, register: 3, beneficiary: "recipient" },                  // back in time
        { at: 1 * DAY + 1 * HOUR, register: 6, beneficiary: "operator", refused: true }, // another beneficiary
        { at: 1 * DAY + 2 * HOUR, register: 8, beneficiary: "owner" },
        { at: 1 * DAY + 5 * HOUR, exit: 8 },                           // leaves again once back
        { at: 1 * DAY + 6 * HOUR, exit: 7 },
        { at: WINDOW - 6 * DAY, exit: 1 },                              // not back; its window is still open
        { at: WINDOW + 2 * DAY, register: 5, beneficiary: "owner", refused: true },  // back after its window
    ];

    // Lives through `history`; `upgraded` says whether the contract was upgraded at the cutoff, so
    // that it refuses the registrations marked `refused`.
    async function live(upgraded) {
        const absent = new Set();
        const beneficiaries = { owner: owner.address, recipient: recipient.address, operator: operator.address };
        await (await token.approve(rewards.target, 10n * setup.STAKING_REQUIREMENT)).wait();
        for (const step of history) {
            const at = cutoff + step.at;
            if (step.register !== undefined) {
                const node = nodes[step.register];
                await time.setNextBlockTimestamp(at);
                const registration = register(node, solo(owner.address, beneficiaries[step.beneficiary]));
                if (upgraded && step.refused) {
                    await expect(registration).to.be.revertedWithCustomError(rewards, "NotGrandfathered");
                    current = current.filter((n) => n !== node);
                    absent.add(node);
                } else {
                    await (await registration).wait();
                    absent.delete(node);
                }
            } else {
                const node = nodes[step.exit ?? step.liquidate];
                if (absent.has(node)) continue;
                await time.setNextBlockTimestamp(at);
                await (await remove(node, step.liquidate !== undefined, at)).wait();
            }
        }
        await time.increaseTo(cutoff + WINDOW + 2 * DAY + HOUR);
    }

    async function entries() {
        const result = {};
        for (const node of nodes) result[node.index] = [...await rewards.grandfathered(node.ed25519)];
        return result;
    }

    // Returns `all` with every entry that expired before `now` replaced by no entry: the script
    // leaves those out, and the contract treats the two alike.
    function unexpired(all, now) {
        return Object.fromEntries(Object.entries(all).map(([index, [beneficiary, expiry]]) =>
            [index, expiry !== STAKED && expiry < now ? [ethers.ZeroAddress, 0n] : [beneficiary, expiry]]));
    }

    before(async function () {
        [owner, operator, recipient] = await ethers.getSigners();
        hasher = await setup.bn254Hasher();
        token = await setup.deployToken();
        pool = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_POOL), [owner.address, token.target]);
        rewards = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_REWARDS),
                                             setup.initArgs(token.target, pool.target));
        await (await pool.setBeneficiary(rewards.target)).wait();
        factory = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_FACTORY), [rewards.target]);
        fold = await (await ethers.getContractFactory("MockERC20")).deploy("FOLD Token", "FOLD", 10n ** 27n);
        swap = await (await ethers.getContractFactory("MockTokenSwap")).deploy(token.target, fold.target, 1, 4);
        await (await fold.transfer(swap.target, 10n ** 26n)).wait();

        // Nodes 0 to 2 and 4 to 8 are seeded at the launch; node 3 registers for another beneficiary.
        await setup.seedNodes(rewards, owner.address, [0, 1, 2, 4, 5, 6, 8]);
        current = nodes.filter((node) => [0, 1, 2, 4, 5, 6, 8].includes(node.index));
        await (await rewards.start()).wait();
        await (await token.approve(rewards.target, setup.STAKING_REQUIREMENT)).wait();
        await (await register(nodes[3], solo(owner.address, recipient.address))).wait();
        await time.increase(3 * HOUR);
        cutoff = await time.latest() + 1;
        await time.increaseTo(cutoff);
        snapshotId = await network.provider.send("evm_snapshot");
    });

    afterEach(async function () {
        await network.provider.send("evm_revert", [snapshotId]);
        snapshotId = await network.provider.send("evm_snapshot");
        rewards = await ethers.getContractAt(LEGACY_REWARDS, rewards.target);
        current = nodes.filter((node) => [0, 1, 2, 3, 4, 5, 6, 8].includes(node.index));
    });

    it("are the entries of a contract upgraded at the cutoff", async function () {
        const map = await nodeMap();
        const snapshotCurrent = current;

        await live(false);
        await upgrade();
        const result = await buildSeeds({ remote, rewards: rewards.target, nodeMap: map, cutoff });
        expect(result.check.mismatches).to.deep.equal([]);
        expect(result.check.notInContract).to.deep.equal([]);
        for (const tx of result.transactions) await (await owner.sendTransaction({ to: tx.to, data: tx.data })).wait();
        const seeded = await entries();
        const list = formatList(result);

        await network.provider.send("evm_revert", [snapshotId]);
        snapshotId = await network.provider.send("evm_snapshot");
        rewards = await ethers.getContractAt(LEGACY_REWARDS, rewards.target);
        current = snapshotCurrent;
        await upgrade();
        await live(true);
        const native = await entries();

        const now = BigInt(await time.latest());
        expect(unexpired(seeded, now)).to.deep.equal(unexpired(native, now));
        // Each case of the history ends in the entry it should.
        const left = (offset) => [owner.address, BigInt(cutoff + offset + WINDOW)];
        expect(native[0]).to.deep.equal([ethers.ZeroAddress, 0n]);                     // never left
        expect(native[1]).to.deep.equal(left(WINDOW - 6 * DAY));                                // still open
        expect(native[2]).to.deep.equal(left(HOUR));                                    // expired
        expect(native[3]).to.deep.equal([recipient.address, STAKED]);                   // came back
        expect(native[4]).to.deep.equal(left(3 * HOUR));                                // liquidated
        expect(native[5]).to.deep.equal(left(2 * HOUR));                                // came back too late
        expect(native[6]).to.deep.equal(left(5 * HOUR));                                // came back for another beneficiary
        expect(native[7]).to.deep.equal([ethers.ZeroAddress, 0n]);                     // new after the cutoff
        expect(native[8]).to.deep.equal(left(DAY + 5 * HOUR));                          // came back, left again
        expect(list).to.include("which the upgraded contract would have refused");
    });

    it("list an entry whose window has ended, but leave it out of the seeds and the transaction", async function () {
        const map = await nodeMap();
        await live(false);
        await upgrade();
        const result = await buildSeeds({ remote, rewards: rewards.target, nodeMap: map, cutoff });
        const hex = (node) => ethers.toBeHex(node.ed25519, 32);
        const seededKeys = result.transactions.flatMap((tx) =>
            rewards.interface.decodeFunctionData("seedGrandfathered", tx.data)[0].map((seed) => ethers.toBeHex(seed.ed25519Pubkey, 32)));
        expect(seededKeys).to.deep.equal(result.seeds.map((seed) => seed.ed25519Pubkey));
        expect(seededKeys).to.have.members([hex(nodes[1]), hex(nodes[3])]);
        expect(result.expired.map((entry) => entry.ed25519Pubkey)).to.have.members(
            [2, 4, 5, 6, 8].map((i) => hex(nodes[i])));
        const list = formatList(result);
        expect(list).to.include(`${hex(nodes[2]).slice(2)}  ${owner.address}`);
        expect(list).to.include(`its window ended ${new Date((cutoff + HOUR + WINDOW) * 1000).toISOString()
            .replace("T", " ").replace(/\.000Z$/, " UTC")}, so it needs no entry`);
    });

    it("stop at a node that left without being in the node map", async function () {
        const map = await nodeMap();
        const line = lineOf(map, nodes[1]);
        const key = line.split(" ")[0];
        await live(false);
        await expect(buildSeeds({ remote, rewards: rewards.target, nodeMap: map.replace(line + "\n", ""), cutoff }))
            .to.be.rejectedWith(`BN254 key ${key}`);
    });

    it("report the exit of a listed contract entry that oxend did not know, and give it no entry", async function () {
        const map = await nodeMap();
        const line = lineOf(map, nodes[1]);
        const key = line.split(" ")[0];
        const other = "ab".repeat(64);
        await live(false);
        await upgrade();
        const result = await buildSeeds({ remote, rewards: rewards.target, nodeMap: map.replace(line + "\n", ""),
                                          unknownToOxend: [key, other], cutoff });
        expect(result.unknown).to.have.length(1);
        expect(result.unknown[0]).to.include({ bn254: key, time: BigInt(cutoff + WINDOW - 6 * DAY), liquidated: false });
        const hex = ethers.toBeHex(nodes[1].ed25519, 32);
        expect([...result.seeds, ...result.expired, ...result.notSeeded].map((e) => e.ed25519Pubkey)).to.not.include(hex);
        const list = formatList(result);
        expect(list).to.include("Not seeded: contract entries that oxend did not know (1):");
        expect(list).to.include(`  node ${result.unknown[0].id}  ${key}`);

        // A key in neither the map nor the list still stops the script
        await expect(buildSeeds({ remote, rewards: rewards.target, nodeMap: map.replace(line + "\n", ""),
                                  unknownToOxend: [other], cutoff }))
            .to.be.rejectedWith(`BN254 key ${key}`);
    });

    it("refuse a key that is both in the node map and among the entries that oxend did not know", async function () {
        const map = await nodeMap();
        const key = lineOf(map, nodes[1]).split(" ")[0];
        await expect(buildSeeds({ remote, rewards: rewards.target, nodeMap: map, unknownToOxend: [key], cutoff }))
            .to.be.rejectedWith(`keys both in the node map and among the entries that oxend did not know:\n  ${key}`);
    });

    it("report a node whose operator beneficiary differs between oxend and the contract", async function () {
        const map = await nodeMap();
        const line = lineOf(map, nodes[0]);
        const changed = line.replace(owner.address, operator.address);
        const result = await buildSeeds({ remote, rewards: rewards.target, nodeMap: map.replace(line, changed), cutoff });
        expect(result.check.mismatches).to.have.length(1);
        expect(result.check.mismatches[0]).to.include(`operator beneficiary ${owner.address}, oxend ${operator.address}`);
    });

    it("read a map made from oxend's get_service_nodes and bls_exit_liquidation_list responses", async function () {
        // oxend's responses for the contract's nodes, with node 4 in the exit list, in the form oxend
        // gives them (upper-case hex, addresses not checksummed, extra fields)
        const [ids] = await rewards.allServiceNodeIDs();
        const states = [], exits = [];
        for (const id of ids) {
            const sn = await rewards.serviceNodes(id);
            const info = {
                service_node_pubkey: ethers.toBeHex(sn.ed25519Pubkey, 32).slice(2).toUpperCase(),
                pubkey_bls: (ethers.toBeHex(sn.blsPubkey.X, 32).slice(2) + ethers.toBeHex(sn.blsPubkey.Y, 32).slice(2)).toUpperCase(),
                operator_address: sn.operator.toLowerCase(),
                contributors: sn.contributors.map((c) => ({
                    address: c.staker.addr, amount: ethers.toQuantity(c.stakedAmount), beneficiary: c.staker.beneficiary.toLowerCase(),
                })),
                active: true,
            };
            if (sn.ed25519Pubkey === nodes[4].ed25519) exits.push({ height: 1, info, type: "exit" });
            else states.push(info);
        }
        const hash = "ab".repeat(32);
        const map = mapFromOxend({ result: { height: 1234, block_hash: hash, service_node_states: states } }, { result: exits });
        const expected = (await nodeMap()).split("\n").filter((line) => line && !line.startsWith("#"))
            .sort((a, b) => (a.split(" ")[1] < b.split(" ")[1] ? -1 : 1));
        expect(map.split("\n").filter((line) => line && !line.startsWith("#"))).to.deep.equal(expected);
        expect(map).to.include(`at oxen block 1234,\n# block hash ${hash}.\n`);
        expect(map).to.include(`# ${ids.length - 1} nodes from oxend's node list and 1 removed nodes awaiting exit`);
        expect(loadSnapshot(map).size).to.equal(ids.length);
        expect(() => mapFromOxend({ result: { service_node_states: states } }, { result: exits }))
            .to.throw("no height or block_hash");
    });

    it("include the mainnet map at the last oxen block before the cutoff", function () {
        const text = fs.readFileSync(MAINNET.nodeMap, "utf8");
        const nodes = loadSnapshot(text);
        expect(nodes.size).to.equal(1247);
        expect(new Set([...nodes.values()].map((node) => node.ed25519)).size).to.equal(1247);
        expect(text).to.include("at oxen block 2265358,\n# block hash " +
            "f9c47c1cbb6f7809f911496bff874a1acd86c46d9063866dafd3ef5332b1098e.\n");
        expect(MAINNET.grandfatherCutoff).to.equal(1797379200n);

        // The contract entries that oxend did not know are, by definition, not in the map
        const unknown = MAINNET.unknownToOxend.map((entry) => entry.bn254);
        expect(new Set(unknown).size).to.equal(7);
        for (const key of unknown) expect(nodes.has(key)).to.equal(false);
    });

    describe("mainnet cutoff", function () {
        it("is the default on Arbitrum One", function () {
            const logged = [];
            expect(grandfatherCutoff(42161n, undefined, (line) => logged.push(line))).to.equal(1797379200n);
            expect(grandfatherCutoff("0xa4b1", "")).to.equal(1797379200n);
            expect(logged).to.deep.equal(["GRANDFATHER_CUTOFF not set: using the mainnet cutoff 1797379200"]);
            expect(grandfatherCutoff(42161n, "1797379200")).to.equal(1797379200n);
        });

        it("may not be changed on Arbitrum One", function () {
            expect(() => grandfatherCutoff(42161n, "1797379201"))
                .to.throw("GRANDFATHER_CUTOFF 1797379201 differs from the mainnet cutoff 1797379200: the cutoff and the " +
                          "committed node map go together, and are changed in scripts/mainnet.js");
        });

        it("must be given on another network", function () {
            expect(() => grandfatherCutoff(31337n, undefined)).to.throw("GRANDFATHER_CUTOFF must be set");
            expect(grandfatherCutoff(31337n, "123")).to.equal(123n);
        });
    });

    describe("node map", function () {
        const key = (byte) => byte.repeat(128);
        const ed = (byte) => byte.repeat(64);
        const address = ethers.getAddress("0x" + "ab".repeat(20));

        it("ignores comments and blank lines", function () {
            const nodes = loadSnapshot(`# at block 1\n\n${key("1")} ${ed("2")} ${address}\n`);
            expect([...nodes.entries()]).to.deep.equal([[key("1"), { ed25519: ed("2"), beneficiary: address, line: 3 }]]);
        });

        it("rejects a malformed line, naming it", function () {
            expect(() => loadSnapshot(`${key("1")} ${ed("2")} ${address}\n${key("3")} ${ed("4")}\n`))
                .to.throw("node map line 2 is malformed");
            expect(() => loadSnapshot(`${key("1")}  ${ed("2")} ${address}\n`)).to.throw("node map line 1 is malformed");
        });

        it("rejects a BN254 key that is in it twice, naming the line", function () {
            expect(() => loadSnapshot(`${key("1")} ${ed("2")} ${address}\n${key("1")} ${ed("4")} ${address}\n`))
                .to.throw(`node map line 2 repeats the BN254 key of line 1: ${key("1")}`);
        });

        it("has a list of entries that oxend did not know, one key per line", function () {
            expect(loadKeyList(`# removed\n\n${key("1")}\n${key("2")}\n`)).to.deep.equal([key("1"), key("2")]);
            expect(() => loadKeyList(`${key("1")}\n${ed("2")}\n`)).to.throw("key list line 2 is not a BN254 key");
        });

        it("rejects an Ed25519 public key that is in it twice, naming the line", function () {
            expect(() => loadSnapshot(`${key("1")} ${ed("2")} ${address}\n${key("3")} ${ed("2")} ${address}\n`))
                .to.throw(`node map line 2 repeats the Ed25519 public key of line 1: ${ed("2")}`);
        });
    });
});
