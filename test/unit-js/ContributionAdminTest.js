const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const bls = require("../../scripts/bls381.js");
const setup = require("./rewardsSetup.js");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");

const LEGACY_FACTORY = "contracts/test/legacy/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const CONTRIBUTION = "contracts/ServiceNodeContribution.sol:ServiceNodeContribution";
const EXIT = "exitBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";
const STAKE = setup.STAKING_REQUIREMENT;
const OPERATOR_MINIMUM = STAKE / 4n;
const WITHDRAWAL_DELAY = 24 * 60 * 60;
const MINIMUM_EXIT_AGE = 2 * 60 * 60;
const VESTING_DURATION = 2 * 365 * 24 * 60 * 60;
const STATUS_WAIT_FOR_OPERATOR = 0n;
const STATUS_OPEN = 1n;
const STATUS_WAIT_FOR_FINALIZED = 2n;
const STATUS_FINALIZED = 3n;

// Multi-contributor contracts whose admin, the account that created and configures them, is not
// their operator: in particular token vesting contracts, which can contribute and withdraw but
// cannot configure a contract, operated for an investor by the investor's wallet.
describe("Multi-contributor contracts with a separate admin", function () {
    // `admin` is also the vesting contract's beneficiary: the investor's wallet, which controls the
    // vesting contract and creates its multi-contributor contracts.
    let owner, admin, revoker, operator, contributor, reservedContributor, stranger;
    let token, rewards, factory, vesting, chainId;
    let nextNode = 100;

    function popFor(node, operatorAddress) {
        const message = ethers.solidityPacked(
            ["uint256", "address", "bytes", "address", "uint256"],
            [chainId, rewards.target, bls.pubkeyBytes(bls.publicKey(node.bls381Sk)), operatorAddress, node.ed25519],
        );
        return bls.signatureWords(bls.sign(node.bls381Sk, message, bls.REGISTRATION_DST));
    }

    function params(node) {
        return [node.ed25519, 1, 2, 0];
    }

    // Creates a contract for a new node with `operatorAddress` as operator, from `creator`.
    async function deployFor(creator, operatorAddress, { reserved = [], manualFinalize = false } = {}) {
        const node = setup.testNode(nextNode++);
        const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
        const tx = await factory
            .connect(creator)
            .deployFor(operatorAddress, key, popFor(node, operatorAddress), params(node), reserved, manualFinalize);
        const receipt = await tx.wait();
        const event = receipt.logs
            .map((log) => factory.interface.parseLog(log))
            .find((e) => e && e.name === "NewServiceNodeContributionContractV2");
        return { contract: await ethers.getContractAt(CONTRIBUTION, event.args.contributorContract), node, event };
    }

    async function contribute(contract, signer, amount) {
        await (await token.connect(signer).approve(contract.target, amount)).wait();
        return contract.connect(signer).contributeFunds(amount, ethers.ZeroAddress);
    }

    beforeEach(async function () {
        [owner, , admin, revoker, operator, contributor, reservedContributor, stranger] = await ethers.getSigners();
        ({ token, rewards } = await setup.deployRewards());
        await setup.switchToBLS381(rewards, []);
        await (await rewards.start()).wait();
        factory = await upgrades.deployProxy(await ethers.getContractFactory(LEGACY_FACTORY), [rewards.target]);
        factory = await upgrades.upgradeProxy(factory, await linkedFactory(FACTORY), LINKED_LIBRARIES);
        chainId = (await ethers.provider.getNetwork()).chainId;

        const start = (await time.latest()) + 10;
        vesting = await (await ethers.getContractFactory("TokenVestingStaking")).deploy(
            admin.address,
            revoker.address,
            start,
            start + VESTING_DURATION,
            /*transferableBeneficiary*/ true,
            rewards.target,
            factory.target,
            token.target,
        );
        await time.increaseTo(start);
        await (await token.transfer(vesting.target, 2n * STAKE)).wait();
        for (const signer of [operator, contributor, reservedContributor, stranger, admin]) {
            await (await token.transfer(signer.address, 2n * STAKE)).wait();
        }
    });

    describe("with a vesting contract as operator", function () {
        it("registers a node staked entirely by the vesting contract, which can then exit it", async function () {
            const { contract, node, event } = await deployFor(admin, vesting.target);
            expect(event.args.operator).to.equal(vesting.target);
            expect(event.args.admin).to.equal(admin.address);
            expect(event.args.token).to.equal(token.target);
            expect(await contract.operator()).to.equal(vesting.target);
            expect(await contract.admin()).to.equal(admin.address);

            const payee = stranger.address;
            const tx = vesting.connect(admin).contributeFunds(contract.target, STAKE, payee);
            await expect(tx).to.emit(rewards, "NewServiceNodeV3");
            const id = await rewards.ed25519ToServiceNodeID(node.ed25519);
            const sn = await rewards.serviceNodes(id);
            expect(sn.operator).to.equal(vesting.target);
            expect(sn.contributors.map((c) => [c.staker.addr, c.staker.beneficiary, c.stakedAmount])).to.deep.equal([
                [vesting.target, payee, STAKE],
            ]);
            expect(await token.balanceOf(contract.target)).to.equal(0);

            const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            expect([...(await rewards.bls381Pubkey(id))]).to.deep.equal(key);
            await expect(vesting.connect(admin).initiateExitBLSPublicKey(id))
                .to.emit(rewards, "ServiceNodeExitRequestV2")
                .withArgs(id, vesting.target, node.ed25519, key);

            await time.increase(MINIMUM_EXIT_AGE);
            const timestamp = await time.latest();
            const message = ethers.solidityPacked(
                ["uint256", "address", "uint256", "uint256"],
                [chainId, rewards.target, node.ed25519, timestamp],
            );
            const signature = bls.signatureWords(bls.sign(node.bls381Sk, message, bls.EXIT_DST));
            await expect(rewards[EXIT](node.ed25519, timestamp, signature, []))
                .to.emit(rewards, "ServiceNodeExitV2")
                .withArgs(id, owner.address, STAKE, node.ed25519, key);
            expect(await rewards.ed25519ToServiceNodeID(node.ed25519)).to.equal(0);
            expect(await rewards.totalNodes()).to.equal(0);
        });

        it("operates a shared node that other and reserved contributors fill", async function () {
            const reserved = [
                [vesting.target, OPERATOR_MINIMUM],
                [reservedContributor.address, OPERATOR_MINIMUM],
            ];
            const { contract, node } = await deployFor(admin, vesting.target, { reserved });
            await (await vesting.connect(admin).contributeFunds(contract.target, OPERATOR_MINIMUM, admin.address)).wait();
            await (await contribute(contract, reservedContributor, OPERATOR_MINIMUM)).wait();
            await expect(contribute(contract, contributor, STAKE - 2n * OPERATOR_MINIMUM)).to.emit(
                rewards,
                "NewServiceNodeV3",
            );
            const sn = await rewards.serviceNodes(await rewards.ed25519ToServiceNodeID(node.ed25519));
            expect(sn.operator).to.equal(vesting.target);
            expect(sn.contributors.map((c) => c.staker.addr)).to.deep.equal([
                vesting.target,
                reservedContributor.address,
                contributor.address,
            ]);
        });

        it("is finalized by the admin when finalizing manually", async function () {
            const { contract, node } = await deployFor(admin, vesting.target, { manualFinalize: true });
            await (await vesting.connect(admin).contributeFunds(contract.target, OPERATOR_MINIMUM, admin.address)).wait();
            await (await contribute(contract, contributor, STAKE - OPERATOR_MINIMUM)).wait();
            expect(await contract.status()).to.equal(STATUS_WAIT_FOR_FINALIZED);
            await expect(contract.connect(stranger).finalize()).to.be.revertedWithCustomError(contract, "OnlyAdminIsAuthorised");
            await expect(contract.connect(admin).finalize()).to.emit(rewards, "NewServiceNodeV3");
            expect(await rewards.ed25519ToServiceNodeID(node.ed25519)).to.not.equal(0);
        });

        it("lets the vesting contract reset and recover its stake at any time before finalization", async function () {
            const { contract } = await deployFor(admin, vesting.target, { manualFinalize: true });
            await (await vesting.connect(admin).contributeFunds(contract.target, OPERATOR_MINIMUM, admin.address)).wait();
            await (await contribute(contract, contributor, STAKE - OPERATOR_MINIMUM)).wait();
            expect(await contract.status()).to.equal(STATUS_WAIT_FOR_FINALIZED);
            const tx = vesting.connect(admin).withdrawContribution(contract.target);
            await expect(tx).to.changeTokenBalances(
                token,
                [vesting, contributor],
                [OPERATOR_MINIMUM, STAKE - OPERATOR_MINIMUM],
            );
            expect(await contract.status()).to.equal(STATUS_WAIT_FOR_OPERATOR);
            expect(await token.balanceOf(contract.target)).to.equal(0);
        });

        it("refunds everyone when it never fills", async function () {
            const { contract } = await deployFor(admin, vesting.target);
            await (await vesting.connect(admin).contributeFunds(contract.target, OPERATOR_MINIMUM, admin.address)).wait();
            await (await contribute(contract, contributor, OPERATOR_MINIMUM)).wait();
            await time.increase(WITHDRAWAL_DELAY);
            await expect(contract.connect(contributor).withdrawContribution()).to.changeTokenBalance(
                token,
                contributor,
                OPERATOR_MINIMUM,
            );
            await expect(vesting.connect(admin).withdrawContribution(contract.target)).to.changeTokenBalance(
                token,
                vesting,
                OPERATOR_MINIMUM,
            );
            expect(await token.balanceOf(contract.target)).to.equal(0);
        });

        it("refunds the vesting contract when the staking requirement changes before it fills", async function () {
            const { contract } = await deployFor(admin, vesting.target);
            await (await vesting.connect(admin).contributeFunds(contract.target, OPERATOR_MINIMUM, admin.address)).wait();
            await (await rewards.setStakingRequirement(STAKE + 1n)).wait();
            await expect(contribute(contract, contributor, OPERATOR_MINIMUM)).to.be.reverted;
            await expect(vesting.connect(admin).withdrawContribution(contract.target)).to.changeTokenBalance(
                token,
                vesting,
                OPERATOR_MINIMUM,
            );
        });

        it("lets the vesting contract update its beneficiary", async function () {
            const { contract } = await deployFor(admin, vesting.target);
            await (await vesting.connect(admin).contributeFunds(contract.target, OPERATOR_MINIMUM, admin.address)).wait();
            await expect(vesting.connect(admin).updateBeneficiary(contract.target, stranger.address))
                .to.emit(contract, "UpdateStakerBeneficiary")
                .withArgs(vesting.target, stranger.address);
        });
    });

    describe("roles when the operator and admin differ", function () {
        let contract, node;

        beforeEach(async function () {
            ({ contract, node } = await deployFor(admin, operator.address));
        });

        it("records the operator and admin and offers no way to change them", async function () {
            expect(await contract.operator()).to.equal(operator.address);
            expect(await contract.admin()).to.equal(admin.address);
            const mutating = contract.interface.fragments.filter(
                (f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability),
            );
            expect(mutating.map((f) => f.name).filter((n) => /admin|operator/i.test(n))).to.deep.equal([]);
        });

        it("allows only the admin to configure the contract", async function () {
            const other = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(other.bls381Sk));
            const pop = popFor(other, operator.address);
            const calls = {
                updatePubkeys: (c) => c.updatePubkeys(key, pop, other.ed25519, 3, 4),
                updateFee: (c) => c.updateFee(5),
                updateReservedContributors: (c) => c.updateReservedContributors([[operator.address, OPERATOR_MINIMUM]]),
                updateManualFinalize: (c) => c.updateManualFinalize(true),
                resetUpdate: (c) => c.resetUpdate(key, pop, params(other), [], false),
                reset: (c) => c.reset(),
            };
            for (const [name, call] of Object.entries(calls)) {
                for (const signer of [operator, stranger]) {
                    await expect(call(contract.connect(signer)), name)
                        .to.be.revertedWithCustomError(contract, "OnlyAdminIsAuthorised")
                        .withArgs(signer.address, admin.address);
                }
                await expect(call(contract.connect(admin)), name).to.not.be.reverted;
            }
            for (const signer of [operator, stranger]) {
                await expect(contract.connect(signer).finalize()).to.be.revertedWithCustomError(
                    contract,
                    "OnlyAdminIsAuthorised",
                );
                await expect(contract.connect(signer).rescueERC20(token.target)).to.be.revertedWithCustomError(
                    contract,
                    "OnlyAdminIsAuthorised",
                );
            }
        });

        it("refuses resetUpdateAndContribute to both the admin and the operator", async function () {
            for (const signer of [admin, operator]) {
                await expect(
                    contract
                        .connect(signer)
                        .resetUpdateAndContribute(bls.pubkeyWords(bls.publicKey(node.bls381Sk)), popFor(node, operator.address),
                            params(node), [], false, ethers.ZeroAddress, OPERATOR_MINIMUM),
                )
                    .to.be.revertedWithCustomError(contract, "OnlyAdminOperatorIsAuthorised")
                    .withArgs(signer.address, admin.address, operator.address);
            }
        });

        it("keeps the operator's powers from the admin", async function () {
            await expect(contribute(contract, admin, OPERATOR_MINIMUM))
                .to.be.revertedWithCustomError(contract, "FirstContributionMustBeOperator")
                .withArgs(admin.address, operator.address);
            await (await contribute(contract, operator, OPERATOR_MINIMUM)).wait();
            // The admin's withdrawal is an ordinary withdrawal by a non-contributor, not a reset.
            await time.increase(WITHDRAWAL_DELAY);
            await expect(contract.connect(admin).withdrawContribution()).to.changeTokenBalance(token, operator, 0);
            expect(await contract.status()).to.equal(STATUS_OPEN);
            expect(await contract.contributions(operator.address)).to.equal(OPERATOR_MINIMUM);
        });

        it("lets the operator contribute again after the admin resets and updates", async function () {
            await (await contribute(contract, operator, OPERATOR_MINIMUM)).wait();
            const other = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(other.bls381Sk));
            await expect(
                contract.connect(admin).resetUpdate(key, popFor(other, operator.address), params(other), [], false),
            ).to.changeTokenBalance(token, operator, OPERATOR_MINIMUM);
            expect([...(await contract.blsPubkey())]).to.deep.equal(key);
            await (await contribute(contract, operator, OPERATOR_MINIMUM)).wait();
            await expect(contribute(contract, contributor, STAKE - OPERATOR_MINIMUM)).to.emit(rewards, "NewServiceNodeV3");
            expect(await rewards.ed25519ToServiceNodeID(other.ed25519)).to.not.equal(0);
        });

        it("pays rescued tokens to the admin before any contribution and after finalization", async function () {
            const other = await setup.deployToken();
            const excess = 12345n;
            for (const state of ["before contributions", "after finalization"]) {
                if (state === "after finalization") {
                    await (await contribute(contract, operator, OPERATOR_MINIMUM)).wait();
                    await (await contribute(contract, contributor, STAKE - OPERATOR_MINIMUM)).wait();
                    expect(await contract.status()).to.equal(STATUS_FINALIZED);
                }
                for (const t of [token, other]) {
                    await (await t.transfer(contract.target, excess)).wait();
                    await expect(contract.connect(admin).rescueERC20(t.target), state).to.changeTokenBalance(
                        t,
                        admin,
                        excess,
                    );
                }
            }
        });
    });

    describe("roles when the operator is the admin", function () {
        it("lets the creator of a deploy contract do everything as before", async function () {
            const node = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            const tx = factory.connect(operator).deploy(key, popFor(node, operator.address), params(node), [], false);
            await expect(tx)
                .to.emit(factory, "NewServiceNodeContributionContractV2")
                .withArgs(anyValue, token.target, node.ed25519, operator.address, operator.address);
            const receipt = await (await tx).wait();
            const event = receipt.logs.map((l) => factory.interface.parseLog(l)).find((e) => e);
            const contract = await ethers.getContractAt(CONTRIBUTION, event.args.contributorContract);
            expect(await contract.admin()).to.equal(operator.address);
            expect(await contract.operator()).to.equal(operator.address);

            await (await token.connect(operator).approve(contract.target, OPERATOR_MINIMUM)).wait();
            await expect(
                contract
                    .connect(operator)
                    .resetUpdateAndContribute(key, popFor(node, operator.address), params(node), [], false,
                        ethers.ZeroAddress, OPERATOR_MINIMUM),
            ).to.changeTokenBalance(token, operator, -OPERATOR_MINIMUM);
            expect(await contract.status()).to.equal(STATUS_OPEN);

            await (await contract.connect(operator).reset()).wait();
            await (await token.transfer(contract.target, 777n)).wait();
            await expect(contract.connect(operator).rescueERC20(token.target)).to.changeTokenBalance(token, operator, 777n);
        });
    });

    describe("deployFor", function () {
        it("rejects the zero address as operator", async function () {
            const node = setup.testNode(nextNode++);
            await expect(
                factory.deployFor(ethers.ZeroAddress, bls.pubkeyWords(bls.publicKey(node.bls381Sk)),
                    popFor(node, ethers.ZeroAddress), params(node), [], false),
            ).to.be.revertedWithCustomError(factory, "OperatorIsZeroAddress");
        });

        it("rejects a proof of possession made for another operator", async function () {
            const node = setup.testNode(nextNode++);
            await expect(
                factory.connect(admin).deployFor(operator.address, bls.pubkeyWords(bls.publicKey(node.bls381Sk)),
                    popFor(node, admin.address), params(node), [], false),
            ).to.be.revertedWithCustomError(rewards, "InvalidBLS381ProofOfPossession");
        });

        it("reverts before the switch as deploy does", async function () {
            const bn254Mode = await setup.deployRewards();
            const bn254Factory = await upgrades.deployProxy(await linkedFactory(FACTORY), [
                bn254Mode.rewards.target,
            ], LINKED_LIBRARIES);
            const node = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            const pop = popFor(node, operator.address);
            await expect(
                bn254Factory.connect(admin).deployFor(operator.address, key, pop, params(node), [], false),
            ).to.be.revertedWithCustomError(bn254Mode.rewards, "BLS381ModeNotActive");
            await expect(
                bn254Factory.connect(operator).deploy(key, pop, params(node), [], false),
            ).to.be.revertedWithCustomError(bn254Mode.rewards, "BLS381ModeNotActive");
        });

        it("tracks the contracts it creates", async function () {
            const { contract } = await deployFor(stranger, operator.address);
            expect(await factory.owns(contract.target)).to.equal(true);
        });
    });

    describe("deployForNewToken", function () {
        const NEW_STAKE = 25_000n * 10n ** 18n;
        const NEW_OPERATOR_MINIMUM = NEW_STAKE / 4n;
        let newToken;

        // Adds a new token to `contract` through the upgrade that sets it
        async function addNewToken(contract) {
            const Rewards = await linkedFactory(REWARDS);
            return upgrades.upgradeProxy(contract, Rewards, {
                ...LINKED_LIBRARIES,
                call: { fn: "initializeV2", args: [newToken.target, NEW_STAKE, NEW_STAKE, 0] },
            });
        }

        async function deployForNewToken(creator, operatorAddress) {
            const node = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            const tx = await factory
                .connect(creator)
                .deployForNewToken(operatorAddress, key, popFor(node, operatorAddress), params(node), [], false);
            const receipt = await tx.wait();
            const event = receipt.logs
                .map((log) => factory.interface.parseLog(log))
                .find((e) => e && e.name === "NewServiceNodeContributionContractV2");
            return { contract: await ethers.getContractAt(CONTRIBUTION, event.args.contributorContract), node, event };
        }

        beforeEach(async function () {
            newToken = await (await ethers.getContractFactory("MockERC20")).deploy("New Token", "NEW", 100n * NEW_STAKE);
            for (const signer of [operator, contributor])
                await (await newToken.transfer(signer.address, 2n * NEW_STAKE)).wait();
        });

        it("creates a new token contract with a separate operator and registers its node in the new token", async function () {
            rewards = await addNewToken(rewards);
            const { contract, node, event } = await deployForNewToken(admin, operator.address);
            expect(event.args.operator).to.equal(operator.address);
            expect(event.args.admin).to.equal(admin.address);
            expect(event.args.token).to.equal(newToken.target);
            expect(await contract.operator()).to.equal(operator.address);
            expect(await contract.admin()).to.equal(admin.address);
            expect(await contract.TOKEN()).to.equal(newToken.target);
            expect(await contract.stakingRequirement()).to.equal(NEW_STAKE);

            await expect(contract.connect(admin).updateFee(5)).to.not.be.reverted;
            await expect(contract.connect(operator).updateFee(6))
                .to.be.revertedWithCustomError(contract, "OnlyAdminIsAuthorised")
                .withArgs(operator.address, admin.address);

            for (const [signer, amount] of [[operator, NEW_OPERATOR_MINIMUM], [contributor, NEW_STAKE - NEW_OPERATOR_MINIMUM]])
                await (await newToken.connect(signer).approve(contract.target, amount)).wait();
            await (await contract.connect(operator).contributeFunds(NEW_OPERATOR_MINIMUM, ethers.ZeroAddress)).wait();
            await expect(contract.connect(contributor).contributeFunds(NEW_STAKE - NEW_OPERATOR_MINIMUM, ethers.ZeroAddress))
                .to.emit(rewards, "NewServiceNodeV3")
                .withArgs(anyValue, contract.target, newToken.target, anyValue, anyValue, anyValue);
            const id = await rewards.ed25519ToServiceNodeID(node.ed25519);
            expect(await rewards.stakedInNewToken(id)).to.equal(true);
            expect(await newToken.balanceOf(rewards.target)).to.equal(NEW_STAKE);
        });

        it("rejects the zero address as operator", async function () {
            rewards = await addNewToken(rewards);
            const node = setup.testNode(nextNode++);
            await expect(
                factory.deployForNewToken(ethers.ZeroAddress, bls.pubkeyWords(bls.publicKey(node.bls381Sk)),
                    popFor(node, ethers.ZeroAddress), params(node), [], false),
            ).to.be.revertedWithCustomError(factory, "OperatorIsZeroAddress");
        });

        it("rejects a proof of possession made for another operator", async function () {
            rewards = await addNewToken(rewards);
            const node = setup.testNode(nextNode++);
            await expect(
                factory.connect(admin).deployForNewToken(operator.address, bls.pubkeyWords(bls.publicKey(node.bls381Sk)),
                    popFor(node, admin.address), params(node), [], false),
            ).to.be.revertedWithCustomError(rewards, "InvalidBLS381ProofOfPossession");
        });

        it("refuses a contract until the new token is set", async function () {
            const node = setup.testNode(nextNode++);
            await expect(
                factory.connect(admin).deployForNewToken(operator.address, bls.pubkeyWords(bls.publicKey(node.bls381Sk)),
                    popFor(node, operator.address), params(node), [], false),
            ).to.be.revertedWithCustomError(await ethers.getContractFactory(CONTRIBUTION), "NewTokenNotSet");
        });

        it("reverts before the switch as deployNewToken does", async function () {
            const bn254Mode = await setup.deployRewards();
            const bn254Rewards = await addNewToken(bn254Mode.rewards);
            const bn254Factory = await upgrades.deployProxy(await linkedFactory(FACTORY), [bn254Rewards.target], LINKED_LIBRARIES);
            const node = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            const pop = popFor(node, operator.address);
            await expect(
                bn254Factory.connect(admin).deployForNewToken(operator.address, key, pop, params(node), [], false),
            ).to.be.revertedWithCustomError(bn254Rewards, "BLS381ModeNotActive");
            await expect(
                bn254Factory.connect(operator).deployNewToken(key, pop, params(node), [], false),
            ).to.be.revertedWithCustomError(bn254Rewards, "BLS381ModeNotActive");
        });

        it("tracks the contracts it creates", async function () {
            rewards = await addNewToken(rewards);
            const { contract } = await deployForNewToken(stranger, operator.address);
            expect(await factory.owns(contract.target)).to.equal(true);
        });
    });

    // A new contract goes through the reset path: it clears its reserved contributors and emits
    // `Reset`, and then sets the node's keys, fee, reserved contributors and finalisation mode.
    describe("events at creation", function () {
        const NEW_STAKE = 25_000n * 10n ** 18n;

        // Creates a contract with the factory function `fn` for a new node operated by `op`, from
        // `creator`, and checks every event that the new contract emitted while it was created.
        async function expectCreationEvents(fn, creator, op, stake) {
            const node = setup.testNode(nextNode++);
            const key = bls.pubkeyWords(bls.publicKey(node.bls381Sk));
            const nodeParams = [node.ed25519, 1, 2, 7];
            const reserved = [[op.address, stake / 4n], [reservedContributor.address, stake / 4n]];
            const forOperator = fn.startsWith("deployFor");
            const args = [key, popFor(node, op.address), nodeParams, reserved, true];
            const tx = await factory.connect(creator)[fn](...(forOperator ? [op.address, ...args] : args));
            const receipt = await tx.wait();
            const created = receipt.logs
                .map((log) => factory.interface.parseLog(log))
                .find((e) => e && e.name === "NewServiceNodeContributionContractV2");
            const contract = await ethers.getContractAt(CONTRIBUTION, created.args.contributorContract);
            const events = receipt.logs
                .filter((log) => log.address === contract.target)
                .map((log) => contract.interface.parseLog(log))
                .map((e) => [e.name, e.args]);
            expect(events).to.deep.equal([
                ["UpdateReservedContributors", [[]]],
                ["Reset", []],
                ["UpdatePubkeysV2", [key, node.ed25519]],
                ["UpdateFee", [7n]],
                ["UpdateReservedContributors", [reserved]],
                ["UpdateManualFinalize", [true]],
            ]);
        }

        async function addNewToken() {
            const newToken = await (await ethers.getContractFactory("MockERC20")).deploy("New Token", "NEW", NEW_STAKE);
            const Rewards = await linkedFactory(REWARDS);
            rewards = await upgrades.upgradeProxy(rewards, Rewards, {
                ...LINKED_LIBRARIES,
                call: { fn: "initializeV2", args: [newToken.target, NEW_STAKE, NEW_STAKE, 0] },
            });
        }

        it("are the same from deploy", async function () {
            await expectCreationEvents("deploy", operator, operator, STAKE);
        });

        it("are the same from deployFor", async function () {
            await expectCreationEvents("deployFor", admin, operator, STAKE);
        });

        it("are the same from deployNewToken", async function () {
            await addNewToken();
            await expectCreationEvents("deployNewToken", operator, operator, NEW_STAKE);
        });

        it("are the same from deployForNewToken", async function () {
            await addNewToken();
            await expectCreationEvents("deployForNewToken", admin, operator, NEW_STAKE);
        });
    });
});
