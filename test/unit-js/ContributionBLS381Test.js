const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const bls = require("../../scripts/bls381.js");
const bn254 = require("./bn254.js");
const setup = require("./rewardsSetup.js");

const LEGACY_REWARDS = "contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards";
const LEGACY_FACTORY = "contracts/test/legacy/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const LEGACY_CONTRIBUTION = "contracts/test/legacy/ServiceNodeContribution.sol:ServiceNodeContribution";
const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const CONTRIBUTION = "contracts/ServiceNodeContribution.sol:ServiceNodeContribution";
const WITHDRAWAL_DELAY = 24 * 60 * 60;
const OPERATOR_SHARE = setup.STAKING_REQUIREMENT / 4n;

// Multi-contributor contracts created before the switch, by the factory that is deployed today,
// against the rewards contract once it has been upgraded and switched, followed by the upgraded
// factory and its BLS12-381 contribution contracts.
describe("Multi-contributor contracts and the switch to BLS12-381", function () {
    let owner, foundationPool, operator, alice, bob;
    let token, rewards, factory, bn256g2;

    async function deployContract(factoryContract, contractName, key, sig, node, manualFinalize) {
        // The deployed factory creates a contract with `deploy`, and the upgraded one a SESH contract
        // with `deploySESH`.
        const create = contractName === LEGACY_CONTRIBUTION ? "deploy" : "deploySESH";
        const tx = await factoryContract.connect(operator)[create](key, sig, [node.ed25519, 5, 6, 0], [], manualFinalize);
        const receipt = await tx.wait();
        const event = receipt.logs
            .map((log) => factoryContract.interface.parseLog(log))
            // The deployed factory emits the first version of the event and the upgraded one V2.
            .find((e) => e && e.name.startsWith("NewServiceNodeContributionContract"));
        return ethers.getContractAt(contractName, event.args[0]);
    }

    async function contribute(contract, signer, amount) {
        await (await token.connect(signer).approve(await contract.getAddress(), amount)).wait();
        return contract.connect(signer).contributeFunds(amount, ethers.ZeroAddress);
    }

    async function upgradeRewards() {
        rewards = await upgrades.upgradeProxy(rewards, await linkedFactory(REWARDS), LINKED_LIBRARIES);
    }

    beforeEach(async function () {
        [owner, foundationPool, operator, alice, bob] = await ethers.getSigners();
        token = await setup.deployToken();
        rewards = await upgrades.deployProxy(
            await ethers.getContractFactory(LEGACY_REWARDS),
            setup.initArgs(await token.getAddress(), foundationPool.address),
        );
        await (await rewards.start()).wait();
        factory = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_FACTORY), [
            await rewards.getAddress(),
        ]);
        bn256g2 = await setup.bn254Hasher();
        for (const signer of [operator, alice, bob]) {
            await (await token.transfer(signer.address, 2n * setup.STAKING_REQUIREMENT)).wait();
        }
    });

    describe("an old contribution contract after the switch", function () {
        let waiting, open, filled;
        const nodes = [setup.testNode(0), setup.testNode(1), setup.testNode(2), setup.testNode(3)];

        async function deployLegacy(node, manualFinalize) {
            const pop = await bn254.proofOfPossession(bn256g2, rewards, node.bn254Sk, operator.address, node.ed25519);
            return deployContract(factory, LEGACY_CONTRIBUTION, bn254.pubkey(node.bn254Sk), pop, node, manualFinalize);
        }

        beforeEach(async function () {
            waiting = await deployLegacy(nodes[0], false);
            open = await deployLegacy(nodes[1], false);
            await (await contribute(open, operator, OPERATOR_SHARE)).wait();
            await (await contribute(open, alice, OPERATOR_SHARE)).wait();
            filled = await deployLegacy(nodes[2], true);
            await (await contribute(filled, operator, OPERATOR_SHARE)).wait();
            await (await contribute(filled, alice, setup.STAKING_REQUIREMENT - OPERATOR_SHARE)).wait();

            await upgradeRewards();
            await setup.switchToBLS381(rewards, []);
        });

        it("cannot be created", async function () {
            const node = nodes[3];
            const sig = { sigs0: 1, sigs1: 2, sigs2: 3, sigs3: 4 };
            await expect(
                factory.connect(operator).deploy(bn254.pubkey(node.bn254Sk), sig, [node.ed25519, 0, 0, 0], [], false),
            ).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
        });

        it("cannot update its keys", async function () {
            const node = nodes[3];
            const sig = { sigs0: 1, sigs1: 2, sigs2: 3, sigs3: 4 };
            await expect(
                waiting.connect(operator).updatePubkeys(bn254.pubkey(node.bn254Sk), sig, node.ed25519, 0, 0),
            ).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
            await expect(
                waiting
                    .connect(operator)
                    .resetUpdateAndContribute(bn254.pubkey(node.bn254Sk), sig, [node.ed25519, 0, 0, 0], [], false, ethers.ZeroAddress, 0),
            ).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
        });

        it("cannot register its node by the last contribution, and refunds its contributors", async function () {
            await expect(contribute(open, bob, setup.STAKING_REQUIREMENT / 2n)).to.be.revertedWithCustomError(
                rewards,
                "BLS381ModeActive",
            );
            await time.increase(WITHDRAWAL_DELAY);
            await expect(open.connect(alice).withdrawContribution()).to.changeTokenBalance(token, alice, OPERATOR_SHARE);
            await expect(open.connect(operator).withdrawContribution()).to.changeTokenBalance(
                token,
                operator,
                OPERATOR_SHARE,
            );
            expect(await token.balanceOf(await open.getAddress())).to.equal(0);
        });

        it("cannot be finalized, and refunds its contributors on reset", async function () {
            await expect(filled.connect(operator).finalize()).to.be.revertedWithCustomError(rewards, "BLS381ModeActive");
            await expect(filled.connect(operator).reset()).to.changeTokenBalances(
                token,
                [operator, alice],
                [OPERATOR_SHARE, setup.STAKING_REQUIREMENT - OPERATOR_SHARE],
            );
            expect(await token.balanceOf(await filled.getAddress())).to.equal(0);
        });
    });

    describe("the upgraded factory", function () {
        let chainId;

        beforeEach(async function () {
            await upgradeRewards();
            factory = await upgrades.upgradeProxy(factory, await linkedFactory(FACTORY), LINKED_LIBRARIES);
            chainId = (await ethers.provider.getNetwork()).chainId;
        });

        function popFor(node) {
            const message = ethers.solidityPacked(
                ["uint256", "address", "bytes", "address", "uint256"],
                [chainId, rewards.target, bls.pubkeyBytes(bls.publicKey(node.bls381Sk)), operator.address, node.ed25519],
            );
            return bls.signatureWords(bls.sign(node.bls381Sk, message, bls.REGISTRATION_DST));
        }

        it("cannot create a contract before the switch", async function () {
            const node = setup.testNode(10);
            await expect(
                factory.connect(operator).deploySESH(bls.pubkeyWords(bls.publicKey(node.bls381Sk)), popFor(node), [node.ed25519, 0, 0, 0], [], false),
            ).to.be.revertedWithCustomError(rewards, "BLS381ModeNotActive");
        });

        it("creates a contract that registers its node with the BLS12-381 key", async function () {
            await setup.switchToBLS381(rewards, []);
            const node = setup.testNode(11);
            const pubkey = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            const contract = await deployContract(factory, CONTRIBUTION, pubkey, popFor(node), node, false);
            expect([...(await contract.blsPubkey())]).to.deep.equal(pubkey);
            expect([...(await contract.blsSignature())]).to.deep.equal(popFor(node));

            await (await contribute(contract, operator, OPERATOR_SHARE)).wait();
            const tx = contribute(contract, alice, setup.STAKING_REQUIREMENT - OPERATOR_SHARE);
            await expect(tx).to.emit(rewards, "NewServiceNodeV3");
            await expect(tx).to.emit(contract, "Finalized");

            const id = await rewards.ed25519ToServiceNodeID(node.ed25519);
            expect([...(await rewards.bls381Pubkey(id))]).to.deep.equal(pubkey);
            const sn = await rewards.serviceNodes(id);
            expect(sn.operator).to.equal(operator.address);
            expect(sn.contributors.map((c) => c.staker.addr)).to.deep.equal([operator.address, alice.address]);
            expect(await token.balanceOf(await rewards.getAddress())).to.equal(setup.STAKING_REQUIREMENT);
        });

        it("names a changed staking requirement when it rejects a contribution", async function () {
            await setup.switchToBLS381(rewards, []);
            const node = setup.testNode(14);
            const contract = await deployContract(factory, CONTRIBUTION, bls.pubkeyWords(bls.publicKey(node.bls381Sk)), popFor(node), node, false);
            await (await contribute(contract, operator, OPERATOR_SHARE)).wait();
            const changed = setup.STAKING_REQUIREMENT + 1n;
            await (await rewards.setStakingRequirement(changed)).wait();
            await expect(contribute(contract, alice, OPERATOR_SHARE))
                .to.be.revertedWithCustomError(contract, "RewardsContractStakingRequirementChanged")
                .withArgs(setup.STAKING_REQUIREMENT, changed);
        });

        it("creates a contract whose keys can be replaced with another valid proof of possession", async function () {
            await setup.switchToBLS381(rewards, []);
            const first = setup.testNode(12);
            const second = setup.testNode(13);
            const contract = await deployContract(factory, CONTRIBUTION, bls.pubkeyWords(bls.publicKey(first.bls381Sk)), popFor(first), first, false);
            const pubkey = bls.pubkeyWords(bls.publicKey(second.bls381Sk));
            await expect(contract.connect(operator).updatePubkeys(pubkey, popFor(second), second.ed25519, 0, 0))
                .to.emit(contract, "UpdatePubkeysV2")
                .withArgs(pubkey, second.ed25519);
            await expect(
                contract.connect(operator).updatePubkeys(pubkey, popFor(first), second.ed25519, 0, 0),
            ).to.be.revertedWithCustomError(rewards, "InvalidBLS381ProofOfPossession");
        });
    });
});
