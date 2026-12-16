const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { linkedFactory } = require("../../scripts/linking");
const bls = require("../../scripts/bls381.js");
const setup = require("./rewardsSetup.js");

// These values were produced by oxend's own BLS12-381 code (blst), for oxend's localdev network,
// whose chain ID is hardhat's and whose rewards contract address is given in the fixture.  The
// registration values come from oxend's bls381_registration::sign, and the reward, exit and
// liquidation messages from bls381_signing::rewards_message and removal_message, signed under
// oxend's tags with eth::bls381::sign.
const vectors = require("./fixtures/oxend-bls381-localdev.json");

const ADD = "addBLSPublicKeySESH(bytes32[3],bytes32[6],(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
const VALIDATE = "validateProofOfPossession(bytes32[3],bytes32[6],address,uint256)";
const UPDATE = "updateRewardsBalances(address,bytes,bytes32[6],uint64[])";
const EXIT = "exitBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";
const LIQUIDATE = "liquidateBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";
const REGISTRATION_LEAD_TIME = 3 * 60 * 60;
const SUBMISSION_DELAY = 60;

describe("BLS12-381 values produced by oxend", function () {
    let owner, foundationPool;
    let token, rewards;
    const nodes = vectors.nodes;

    // The contract must be installed at the fixture's address on a fresh chain, because an earlier
    // test may already have deployed a contract there whose storage would remain under the new
    // code.  The tests also move the clock to the fixture's timestamp, far in the future, so the
    // chain is reset again afterwards for the tests that follow.
    let reset = false;

    before(async function () {
        if (BigInt(vectors.chainId) !== BigInt(network.config.chainId)) this.skip();
        await network.provider.send("hardhat_reset");
        reset = true;
    });

    after(async function () {
        if (reset) await network.provider.send("hardhat_reset");
    });

    // The contract lives at a fixed address, so each test starts from a snapshot of the state that
    // this sets up rather than from a new deployment.
    async function registeredNodes() {
        [owner] = await ethers.getSigners();
        token = await setup.deployToken();

        // Installs the rewards contract's code at the address that oxend signs for.
        const implementation = await (await linkedFactory("contracts/ServiceNodeRewards.sol:ServiceNodeRewards")).deploy();
        const code = await ethers.provider.getCode(await implementation.getAddress());
        await network.provider.send("hardhat_setCode", [vectors.rewardsContract, code]);
        rewards = await ethers.getContractAt("contracts/ServiceNodeRewards.sol:ServiceNodeRewards", vectors.rewardsContract);
        foundationPool = await setup.deployPool(token);
        await (await rewards.initialize(...setup.initArgs(await token.getAddress(), await foundationPool.getAddress()))).wait();
        await (await foundationPool.setBeneficiary(vectors.rewardsContract)).wait();

        await setup.switchToBLS381(rewards, []);
        await (await rewards.start()).wait();
        await (await token.approve(vectors.rewardsContract, 3n * setup.STAKING_REQUIREMENT)).wait();
        await (await token.transfer(vectors.rewardsContract, setup.STAKING_REQUIREMENT)).wait();

        // Registers the three nodes, operated by the address that oxend's proofs of possession
        // name, early enough for them to be removable at the fixture's timestamp.
        await time.setNextBlockTimestamp(vectors.timestamp - REGISTRATION_LEAD_TIME);
        const operatorStake = setup.STAKING_REQUIREMENT / 4n;
        for (const node of nodes) {
            const v2 = ethers.getBytes(node.ed25519SignatureV2);
            const params = [node.ed25519Pubkey, ethers.hexlify(v2.slice(0, 32)), ethers.hexlify(v2.slice(32)), 0];
            const contributors = [
                [[vectors.operator, vectors.operator], operatorStake],
                [[owner.address, owner.address], setup.STAKING_REQUIREMENT - operatorStake],
            ];
            await (
                await rewards[ADD](bls.words(node.bls381Pubkey), bls.words(node.proofOfPossession), params, contributors)
            ).wait();
            node.id = await rewards.ed25519ToServiceNodeID(node.ed25519Pubkey);
        }
    }

    beforeEach(async function () {
        await loadFixture(registeredNodes);
    });

    it("accepts oxend's proofs of possession", async function () {
        for (const node of nodes) {
            await expect(
                rewards[VALIDATE](bls.words(node.bls381Pubkey), bls.words(node.proofOfPossession), vectors.operator, node.ed25519Pubkey),
            ).to.not.be.reverted;
            expect(ethers.concat([...(await rewards.bls381Pubkey(node.id))])).to.equal(node.bls381Pubkey);
        }
    });

    // The balances list of oxend's reward vectors, as the contract takes it
    function rewardBalances() {
        return ethers.concat(vectors.reward.balances.map(({ token, amount }) =>
            ethers.solidityPacked(["address", "uint256"], [token, amount])));
    }

    it("signs the reward message that the contract builds, for the token this test deploys", async function () {
        // The vectors name the token at the address that the first deployment from hardhat's
        // default account gets, which is where the fixture deploys the SESH token.
        expect(vectors.reward.balances.map(({ token }) => ethers.getAddress(token))).to.deep.equal([token.target]);
        const message = ethers.solidityPacked(
            ["uint256", "address", "address", "bytes"],
            [vectors.chainId, vectors.rewardsContract, vectors.reward.recipient, rewardBalances()]);
        expect(message).to.equal(vectors.reward.message);
    });

    it("accepts oxend's aggregate reward signature from every node", async function () {
        const { recipient, balances, signatureByAll } = vectors.reward;
        await expect(rewards[UPDATE](recipient, rewardBalances(), bls.words(signatureByAll), []))
            .to.emit(rewards, "RewardsBalanceUpdated")
            .withArgs(ethers.getAddress(recipient), ethers.getAddress(balances[0].token), balances[0].amount, 0);
    });

    it("accepts oxend's aggregate reward signature with a non-signer", async function () {
        const { recipient, balances, signatureWithoutThird } = vectors.reward;
        await expect(rewards[UPDATE](recipient, rewardBalances(), bls.words(signatureWithoutThird), [nodes[2].id])).to.emit(
            rewards,
            "RewardsBalanceUpdated",
        );
        const higher = ethers.solidityPacked(["address", "uint256"], [balances[0].token, BigInt(balances[0].amount) + 1n]);
        await expect(
            rewards[UPDATE](recipient, higher, bls.words(signatureWithoutThird), [nodes[2].id]),
        ).to.be.revertedWithCustomError(rewards, "InvalidBLS381Signature");
    });

    it("accepts oxend's exit and liquidation signatures", async function () {
        await time.setNextBlockTimestamp(vectors.timestamp + SUBMISSION_DELAY);
        await expect(rewards[EXIT](nodes[2].ed25519Pubkey, vectors.timestamp, bls.words(vectors.exitThirdSignedByAll), []))
            .to.emit(rewards, "ServiceNodeExitV2")
            .withArgs(
                nodes[2].id,
                owner.address,
                setup.STAKING_REQUIREMENT,
                nodes[2].ed25519Pubkey,
                bls.words(nodes[2].bls381Pubkey),
            );
        await expect(
            rewards[LIQUIDATE](
                nodes[1].ed25519Pubkey,
                vectors.timestamp,
                bls.words(vectors.liquidateSecondSignedByFirstTwo),
                [],
            ),
        )
            .to.emit(rewards, "ServiceNodeLiquidatedV2")
            .withArgs(nodes[1].id, owner.address, nodes[1].ed25519Pubkey, bls.words(nodes[1].bls381Pubkey));
    });
});
