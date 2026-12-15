// Rehearses the upgrade of the testnet rewards contract and its switch to BLS12-381 on an
// in-process fork of Arbitrum Sepolia, impersonating the owner, with BN254 signatures produced by
// the real testnet service nodes through a local testnet oxend.  It sends nothing to any real
// network.  It is not part of the default test run, because it needs the network; run it with:
//
//   FORK_URL=https://arbitrum-sepolia.gateway.tenderly.co FORK_BLOCK=<recent block> \
//     FORK_CHAIN_ID=421614 npx hardhat test test/fork/TestnetUpgradeRehearsal.js
//
// OXEND_RPC overrides the oxend JSON-RPC endpoint (default http://127.0.0.1:38157/json_rpc).

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { bls12_381 } = require("@noble/curves/bls12-381.js");
const { readState, upgradeRewards, plain } = require("../../scripts/upgrade-rewards-bls381.js");

const CHAIN_ID = 421614n;
const PROXY = "0x0B5C58A27A41D5fE3FF83d74060d761D7dDDc1D2";
const EXPECTED_IMPLEMENTATION = "0x5e23b31f5b1baf14b12d27af5258d6975e6804e4";
const VARIANT = "TestnetServiceNodeRewards";
const NEW_ABI_SOURCE = "contracts/test/TestnetServiceNodeRewards.sol:TestnetServiceNodeRewards";
const RECIPIENT = "0xB0CefD61ddB88176Fb972955341adC6c1d05230e";
// Nodes that oxend deregistered long ago but that are still in the contract.
const LIQUIDATED_IDS = [24n, 25n];
const OXEND_RPC = process.env.OXEND_RPC || "http://127.0.0.1:38157/json_rpc";

const BN254_UPDATE = "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])";
const BN254_LIQUIDATE =
    "liquidateBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";

// Returns the result of an oxend JSON-RPC call, and the response's text, from which integers too
// large for a JavaScript number must be read.
async function oxend(method, params = {}) {
    const response = await fetch(OXEND_RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "eth-sn-contracts-rehearsal" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, params }),
    });
    const text = await response.text();
    const body = JSON.parse(text);
    if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
    return Object.assign(body.result, { text });
}

/** Splits a hex string of 32-byte words into BLSSignatureParams. */
function bn254Signature(hex) {
    const [sigs0, sigs1, sigs2, sigs3] = [0, 1, 2, 3].map((i) => BigInt("0x" + hex.slice(64 * i, 64 * (i + 1))));
    return { sigs0, sigs1, sigs2, sigs3 };
}

function words(hex) {
    const bytes = ethers.getBytes("0x" + hex);
    const result = [];
    for (let i = 0; i < bytes.length; i += 32) result.push(ethers.hexlify(bytes.slice(i, i + 32)));
    return result;
}

/** Moves the fork's clock to `timestamp`, so that a signature made at that time has not expired. */
async function catchUpTo(timestamp) {
    const latest = (await ethers.provider.getBlock("latest")).timestamp;
    if (timestamp > latest) await network.provider.send("evm_setNextBlockTimestamp", [timestamp]);
}

function report(what, gas) {
    console.log(`        ${what}: ${gas} gas`);
}

describe("Testnet rewards contract upgrade rehearsal", function () {
    this.timeout(0);
    let owner, rewards, original;

    before(async function () {
        if (!network.config.forking?.url || (await ethers.provider.getNetwork()).chainId !== CHAIN_ID) this.skip();
        const ownerAddress = await new ethers.Contract(PROXY, ["function owner() view returns (address)"], ethers.provider).owner();
        await network.provider.send("hardhat_impersonateAccount", [ownerAddress]);
        await network.provider.send("hardhat_setBalance", [ownerAddress, ethers.toQuantity(ethers.parseEther("10"))]);
        owner = await ethers.getSigner(ownerAddress);
        rewards = await ethers.getContractAt(NEW_ABI_SOURCE, PROXY, owner);
    });

    it("records the state, upgrades, and reads the same state through the new ABI", async function () {
        original = await readState(PROXY, [RECIPIENT]);
        console.log(`        before: ${original.ids.length} nodes (${original.ids.join(",")}), paused ${original.paused}, ` +
            `staking requirement ${original.stakingRequirement}, recipient rewards ${original.recipients[RECIPIENT][0]}, ` +
            `token balance ${original.tokenBalance}`);

        const result = await upgradeRewards({
            proxy: PROXY,
            variant: VARIANT,
            expectedImplementation: EXPECTED_IMPLEMENTATION,
            signer: owner,
            recipients: [RECIPIENT],
            log: () => {},
        });
        report("deploy ServiceNodeRewardsLib", result.receipts.library.gasUsed);
        report(`deploy ${VARIANT}`, result.receipts.implementation.gasUsed);
        report("ProxyAdmin.upgradeAndCall", result.receipts.upgrade.gasUsed);

        const newAbi = (await ethers.getContractFactory(NEW_ABI_SOURCE, {
            libraries: { ServiceNodeRewardsLib: result.library },
        })).interface.fragments;
        const after = await readState(PROXY, [RECIPIENT], newAbi);
        expect(after).to.deep.equal(original);
        expect(await rewards.bls381Active()).to.equal(false);
        expect(await rewards.bls381KeyCount()).to.equal(0);
        expect(await rewards.VERSION()).to.equal(2);
    });

    it("applies a fresh BN254 reward signature from the testnet nodes", async function () {
        const signed = await oxend("bls_rewards_request", { address: RECIPIENT });
        // Reward amounts exceed 2^53, so JSON.parse can round the amount; it is read from the text.
        const amount = BigInt(signed.text.match(/"amount"\s*:\s*(\d+)/)[1]);
        expect(BigInt("0x" + signed.msg_to_sign.slice(-64))).to.equal(amount);
        const recorded = (await rewards.recipients(RECIPIENT)).rewards;
        console.log(`        oxend signed ${amount} at height ${signed.height}, contract had ${recorded}, ` +
            `non-signers ${JSON.stringify(signed.non_signer_indices)}`);
        expect(amount).to.be.greaterThan(recorded);
        const tx = await rewards[BN254_UPDATE](RECIPIENT, amount, bn254Signature(signed.signature), signed.non_signer_indices);
        await expect(tx).to.emit(rewards, "RewardsBalanceUpdated").withArgs(RECIPIENT, amount, recorded);
        report("BN254 updateRewardsBalance", (await tx.wait()).gasUsed);
        expect((await rewards.recipients(RECIPIENT)).rewards).to.equal(amount);
    });

    it("liquidates the deregistered nodes with fresh BN254 signatures", async function () {
        for (const id of LIQUIDATED_IDS) {
            const node = await rewards.serviceNodes(id);
            const pubkey = ethers.toBeHex(node.ed25519Pubkey, 32).slice(2);
            const signed = await oxend("bls_exit_liquidation_request", { pubkey, liquidate: true });
            const blsPubkey = { X: BigInt("0x" + signed.bls_pubkey.slice(0, 64)), Y: BigInt("0x" + signed.bls_pubkey.slice(64)) };
            expect(blsPubkey.X).to.equal(node.blsPubkey.X);
            await catchUpTo(signed.timestamp);
            const tx = await rewards[BN254_LIQUIDATE](blsPubkey, signed.timestamp, bn254Signature(signed.signature),
                signed.non_signer_indices);
            await expect(tx).to.emit(rewards, "ServiceNodeLiquidated");
            await expect(tx).to.emit(rewards, "ServiceNodeExit");
            report(`BN254 liquidation of node ${id} (non-signers ${JSON.stringify(signed.non_signer_indices)})`,
                (await tx.wait()).gasUsed);
            expect(await rewards.ed25519ToServiceNodeID(node.ed25519Pubkey)).to.equal(0);
        }
        expect(await rewards.totalNodes()).to.equal(BigInt(original.ids.length - LIQUIDATED_IDS.length));
    });

    let oxendNodes;

    it("loads the testnet nodes' BLS12-381 keys and switches", async function () {
        oxendNodes = (await oxend("get_service_nodes", { fields: ["pubkey_ed25519", "pubkey_bls381_uncompressed"] }))
            .service_node_states;
        const eds = oxendNodes.map((sn) => BigInt("0x" + sn.pubkey_ed25519));
        const keys = oxendNodes.map((sn) => words(sn.pubkey_bls381_uncompressed));
        for (const ed of eds) expect(await rewards.ed25519ToServiceNodeID(ed)).to.not.equal(0);
        expect(BigInt(oxendNodes.length)).to.equal(await rewards.totalNodes());

        await (await rewards.pause()).wait();
        const load = await rewards.loadBLS381Pubkeys(eds, keys);
        const loadReceipt = await load.wait();
        report(`loadBLS381Pubkeys, ${eds.length} keys`, loadReceipt.gasUsed);
        const loaded = loadReceipt.logs.map((l) => rewards.interface.parseLog(l)).find((e) => e?.name === "BLS381PubkeysLoaded");
        expect(plain(loaded.args)).to.deep.equal(plain([eds, keys]));
        expect(await rewards.bls381KeyCount()).to.equal(await rewards.totalNodes());

        const activate = await rewards.activateBLS381();
        await expect(activate).to.emit(rewards, "BLS381Activated").withArgs(oxendNodes.length);
        report("activateBLS381", (await activate.wait()).gasUsed);

        const reload = await rewards.loadBLS381Pubkeys(eds, keys);
        await expect(reload).to.emit(rewards, "BLS381PubkeysLoaded");
        report(`repeated loadBLS381Pubkeys, ${eds.length} keys`, (await reload.wait()).gasUsed);
        const reactivate = await rewards.activateBLS381();
        await expect(reactivate).to.emit(rewards, "BLS381Activated").withArgs(oxendNodes.length);
        report("repeated activateBLS381", (await reactivate.wait()).gasUsed);
        await (await rewards.unpause()).wait();
    });

    it("works in BLS12-381 mode with the loaded keys", async function () {
        const zero = { sigs0: 1, sigs1: 2, sigs2: 3, sigs3: 4 };
        await expect(rewards[BN254_UPDATE](RECIPIENT, 1n << 128n, zero, [])).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
        await expect(rewards[BN254_LIQUIDATE]({ X: 1, Y: 2 }, 0, zero, [])).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
        await expect(rewards.aggregatePubkey()).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");

        const G1 = bls12_381.G1.Point;
        let sum = G1.ZERO;
        for (const sn of oxendNodes) {
            const hex = sn.pubkey_bls381_uncompressed;
            sum = sum.add(G1.fromAffine({ x: BigInt("0x" + hex.slice(0, 96)), y: BigInt("0x" + hex.slice(96)) }));
        }
        const { x, y } = sum.toAffine();
        const expected = words(x.toString(16).padStart(96, "0") + y.toString(16).padStart(96, "0"));
        expect(plain(await rewards.bls381AggregatePubkey())).to.deep.equal(expected);

        const [ids, eds, keys] = await rewards.allServiceNodeIDsV2();
        expect(ids.length).to.equal(oxendNodes.length);
        const byEd = new Map(oxendNodes.map((sn) => [BigInt("0x" + sn.pubkey_ed25519), words(sn.pubkey_bls381_uncompressed)]));
        for (let i = 0; i < ids.length; i++) expect(plain(keys[i])).to.deep.equal(byEd.get(eds[i]));
    });
});
