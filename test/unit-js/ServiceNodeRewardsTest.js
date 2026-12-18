const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");
const { getContractEvent } = require("./util");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const setup = require("./rewardsSetup.js");
const bls = require("../../scripts/bls381.js");

describe("ServiceNodeRewards Contract Tests", function () {
    let MockERC20;
    let mockERC20;
    let ServiceNodeRewards;
    let serviceNodeRewards;
    let owner;
    let foundationPool;

    const staking_req = 120000000000n;

    beforeEach(async function () {
        // Deploy a mock ERC20 token
        try {
            // Deploy a mock ERC20 token
            MockERC20 = await ethers.getContractFactory("MockERC20");
            mockERC20 = await MockERC20.deploy("SESH Token", "SESH", 240_000_000n * 1_000_000_000n);
        } catch (error) {
            console.error("Error deploying MockERC20:", error);
        }

        // Get signers
        [owner, foundationPool] = await ethers.getSigners();

        serviceNodeRewards = await upgrades.deployProxy(await linkedFactory("contracts/ServiceNodeRewards.sol:ServiceNodeRewards"),
            [ await mockERC20.getAddress(),              // token address
            await foundationPool.getAddress(),         // foundation pool address
            staking_req,                    // testnet staking requirement
            10,                             // max contributors
            1,                              // liquidator reward ratio
            1,                              // pool share of liquidation ratio
            8                               // recipient ratio
            ], LINKED_LIBRARIES);
    });

    it("Should deploy and set the correct owner", async function () {
        expect(await serviceNodeRewards.owner()).to.equal(owner.address);
    });

    it("Should have zero service nodes", async function () {
        expect(await serviceNodeRewards.totalNodes()).to.equal(0);
    });

    describe("Leave requests of a registered node", function () {
        beforeEach(async function () {
            await serviceNodeRewards.start();
            await setup.registerBN254Nodes(serviceNodeRewards, mockERC20, await setup.bn254Hasher(), owner, [1]);
            expect(await serviceNodeRewards.totalNodes()).to.equal(1);
        });

        it("Test initiate leave is permitted", async function () {
            await serviceNodeRewards.connect(owner).initiateExitBLSPublicKey(1);
        });

        it("Test repeated initiate leave is not permitted before waiting", async function () {
            await expect(serviceNodeRewards.connect(owner).initiateExitBLSPublicKey(1)).to.not.be.reverted;
            await network.provider.send("evm_increaseTime", [(60 * 60 * 1) - 1]);
            await expect(serviceNodeRewards.connect(owner).initiateExitBLSPublicKey(1)).to.be.reverted;
        });

        it("Test repeated initiate leave is permitted after waiting", async function () {
            await expect(serviceNodeRewards.connect(owner).initiateExitBLSPublicKey(1)).to.not.be.reverted;
            await network.provider.send("evm_increaseTime", [(60 * 60 * 1) - 0]);
            await expect(serviceNodeRewards.connect(owner).initiateExitBLSPublicKey(1)).to.not.be.reverted;
        });
    });

    // These tests verify that staking requirements get checked if you bypass the multi-contrib
    // helper and submit directly into the rewards contract.
    describe("Direct rewards contract multi-contributor", function () {
        const ADD_BN254_PUBLIC_KEY =
            "addBLSPublicKey((uint256,uint256),(uint256,uint256,uint256,uint256),(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
        let submitter;
        let contributor;
        let contr_addr;
        let rewards_addr;
        const blsPubkey = {
            X: BigInt("0x28852e6bd8fc98305370c1636e35d3b1fe30cb5d79e5392b1238f18a1f60a1ed"),
            Y: BigInt("0x1d0a9ed200fc6762ce53b42d6c9173a11c233a8e41d634ec7014c00ebb5ed4b0"),
        };
        const blsSig = {
            sigs0: BigInt("0x27ceb4fb24b0cb43c55af0ce2f6463e6d14ec1c7f9edbad7c00fbb31a38e3d53"),
            sigs1: BigInt("0x2386070cdd9a315241a8d351e2185addc042ad36aca524ad93a7862ac452b9a1"),
            sigs2: BigInt("0x2170a69f683f44baabf1c590e6c5863a0d30b84d50144cb2f8cc8cb105fad7e9"),
            sigs3: BigInt("0x0d9e3b16e83584504b5a597e98cfa76f9d7487878b6a03677beed56fe7a1ba39"),
        };
        const snParams = {
            serviceNodePubkey: BigInt("0x3621a81c1ef05d48fc9be9dd590ab0869a70fa751e40d8fbebdb0d90e285dbd8"),
            serviceNodeSignature1: BigInt("0x9812e9d91f4e468c56f77fdbb6735b50c2c3590055efb38f26796a4630d4da42"),
            serviceNodeSignature2: BigInt("0x40779f125038351141f70f5e8d24cc1b70abcd466a28847551cc1496c13ae209"),
            fee: 0
        };
        const op_addr = "0x0123456789abcDEF0123456789abCDef01234567";

        beforeEach(async function () {
            await serviceNodeRewards.start();
            [submitter, contributor] = await ethers.getSigners();
            contr_addr = await contributor.getAddress();
            await mockERC20.transfer(submitter, staking_req);
            rewards_addr = await serviceNodeRewards.getAddress();
            await mockERC20.connect(submitter).approve(rewards_addr, staking_req);
        });

        const get_stakes = function(op_percent, contr_percent) {
            return [
                {
                    staker: {
                        addr:        op_addr,
                        beneficiary: op_addr,
                    },
                    stakedAmount: staking_req * BigInt(op_percent) / 100n,
                },
                {
                    staker: {
                        addr:        contr_addr,
                        beneficiary: contr_addr,
                    },
                    stakedAmount: staking_req * BigInt(contr_percent) / 100n,
                },
            ];
        };

        // These "allow" tests below are testing that we get rejected with
        // InvalidBLSProofOfPossession, which is simply because we aren't generating real BLS
        // signatures here (as the PoP signature depends on the actual rewards contract address),
        // but the staking validation checks happen *before* the PoP signature verification, so if
        // we get that far we consider it successful.

        it("allows 30% operator stake", async function () {
            await expect(serviceNodeRewards.connect(submitter)[ADD_BN254_PUBLIC_KEY](
                blsPubkey,
                blsSig,
                snParams,
                get_stakes(30, 70))).to.be.revertedWithCustomError(serviceNodeRewards, 'InvalidBLSProofOfPossession');
        });

        it("allows 25% operator stake", async function () {
            await expect(serviceNodeRewards.connect(submitter)[ADD_BN254_PUBLIC_KEY](
                blsPubkey,
                blsSig,
                snParams,
                get_stakes(25, 75))).to.be.revertedWithCustomError(serviceNodeRewards, 'InvalidBLSProofOfPossession');
        });

        it("rejects 24% operator stake", async function () {
            await expect(serviceNodeRewards.connect(submitter)[ADD_BN254_PUBLIC_KEY](
                blsPubkey,
                blsSig,
                snParams,
                get_stakes(24, 76))).to.be.revertedWithCustomError(serviceNodeRewards, "InsufficientOperatorContribution");
        });

        it("rejects too little staked", async function () {
            await expect(serviceNodeRewards.connect(submitter)[ADD_BN254_PUBLIC_KEY](
                blsPubkey,
                blsSig,
                snParams,
                get_stakes(25, 74))).to.be.revertedWithCustomError(serviceNodeRewards, "ContributionTotalMismatch");
        });

        it("rejects too much staked", async function () {
            await expect(serviceNodeRewards.connect(submitter)[ADD_BN254_PUBLIC_KEY](
                blsPubkey,
                blsSig,
                snParams,
                get_stakes(25, 76))).to.be.revertedWithCustomError(serviceNodeRewards, "ContributionTotalMismatch");
        });

    });

    describe("FOLD", function () {
        // These tests run with the contract switched to BLS12-381 signatures, because a node can
        // only stake FOLD with a BLS12-381 key.
        const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
        const FACTORY = "contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory";
        const CONTRIBUTION = "contracts/ServiceNodeContribution.sol:ServiceNodeContribution";
        const ADD = "addBLSPublicKeySESH(bytes32[3],bytes32[6],(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
        const ADD_FOLD = "addBLSPublicKeyFOLD(bytes32[3],bytes32[6],(uint256,uint256,uint256,uint16),((address,address),uint256)[])";
        const EXIT = "exitBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";
        const LIQUIDATE = "liquidateBLSPublicKeyWithSignature(uint256,uint256,bytes32[6],uint64[])";
        const UPDATE = "updateRewardsBalances(address,bytes,bytes32[6],uint64[])";

        const foldReq = staking_req * 10n ** 9n / 4n;
        // The grandfather window that the upgrade sets, in seconds
        const WINDOW = 45 * 24 * 3600;
        const node1 = setup.testNode(1);
        const node2 = setup.testNode(2);
        const node3 = setup.testNode(3);
        const keyOf = (node) => bls.pubkeyWords(bls.publicKey(node.bls381Sk));
        const snParams = (node, fee = 0) => [node.ed25519, 0, 0, fee];
        const pack = (token, balance) => ethers.solidityPacked(["address", "uint256"], [token, balance]);
        let token, pool, rewards, Rewards, operator, contributor;
        let chainId;
        // The nodes in `rewards`, whose keys sign for the network
        let active;

        // The proof of possession of `node`'s key for a registration with `operator` in `contract`
        async function pop(node, operator, contract = rewards) {
            const message = ethers.solidityPacked(
                ["uint256", "address", "bytes", "address", "uint256"],
                [chainId, await contract.getAddress(), bls.pubkeyBytes(bls.publicKey(node.bls381Sk)), operator, node.ed25519]);
            return bls.signatureWords(bls.sign(node.bls381Sk, message, bls.REGISTRATION_DST));
        }

        function networkSignature(message, dst) {
            return bls.signatureWords(bls.sign(active.map((node) => node.bls381Sk), message, dst));
        }

        async function register(signer, node, inFold = false) {
            const tx = await rewards.connect(signer)[inFold ? ADD_FOLD : ADD](
                keyOf(node), await pop(node, signer.address), snParams(node), []);
            active.push(node);
            return tx;
        }

        async function remove(signer, node, fn, dst) {
            const timestamp = await time.latest();
            const message = ethers.solidityPacked(
                ["uint256", "address", "uint256", "uint256"], [chainId, await rewards.getAddress(), node.ed25519, timestamp]);
            const tx = await rewards.connect(signer)[fn](node.ed25519, timestamp, networkSignature(message, dst), []);
            active = active.filter((n) => n !== node);
            return tx;
        }

        const exitNode = (node) => remove(owner, node, EXIT, bls.EXIT_DST);
        const liquidateNode1 = () => remove(contributor, node1, LIQUIDATE, bls.LIQUIDATE_DST);

        async function updateBalances(recipient, balances) {
            const message = ethers.solidityPacked(
                ["uint256", "address", "address", "bytes"], [chainId, await rewards.getAddress(), recipient, balances]);
            return rewards[UPDATE](recipient, balances, networkSignature(message, bls.REWARDS_DST), []);
        }

        // Deploys a rewards contract with the pool that has not been upgraded to add FOLD
        async function deployFresh() {
            return upgrades.deployProxy(Rewards, [await mockERC20.getAddress(), await pool.getAddress(), staking_req, 10, 1, 1, 8], LINKED_LIBRARIES);
        }

        // Switches a contract with no nodes to BLS12-381 signatures
        async function switchEmpty(contract) {
            await contract.pause();
            await contract.activateBLS381();
            await contract.unpause();
        }

        // Node 1 is a SESH node registered before the switch to BLS12-381 and the upgrade that
        // adds FOLD
        beforeEach(async function () {
            [owner, operator, contributor] = await ethers.getSigners();
            chainId = (await ethers.provider.getNetwork()).chainId;
            token = await MockERC20.deploy("FOLD Token", "FOLD", foldReq * 100n);
            const RewardRatePool = await ethers.getContractFactory("contracts/RewardRatePool.sol:RewardRatePool");
            pool = await upgrades.deployProxy(RewardRatePool, [ethers.ZeroAddress, await mockERC20.getAddress()]);
            Rewards = await linkedFactory(REWARDS);
            rewards = await deployFresh();
            await pool.setBeneficiary(await rewards.getAddress());
            await pool.addCurrency(token, 151);
            await rewards.start();
            await setup.registerBN254Nodes(rewards, mockERC20, await setup.bn254Hasher(), owner, [node1.index]);
            active = [node1];
            await setup.switchToBLS381(rewards, active);

            const cutoff = await time.latest() + 1;
            rewards = await upgrades.upgradeProxy(rewards, Rewards, { ...LINKED_LIBRARIES, call: { fn: "initializeV2",
                args: [await token.getAddress(), foldReq, foldReq * 10n, cutoff] } });
        });

        it("adds FOLD only inside an upgrade", async function () {
            const fresh = await deployFresh();
            await expect(fresh.initializeV2(await token.getAddress(), foldReq, 1n, 0))
                .to.be.revertedWithCustomError(fresh, "InvalidInitialization");
            expect(await rewards.totalStaked(await mockERC20.getAddress())).to.equal(staking_req);
        });

        it("registers new nodes in FOLD, and SESH nodes only when grandfathered", async function () {
            await token.approve(await rewards.getAddress(), foldReq);
            await expect(register(owner, node2, true)).to.emit(rewards, "NewServiceNodeV3");
            expect(await rewards.stakedInFold(2)).to.be.true;
            expect(await rewards.totalStaked(await token.getAddress())).to.equal(foldReq);

            // Node 1 was registered before the cutoff, so once it leaves it may come back in SESH
            await mockERC20.approve(await rewards.getAddress(), staking_req * 2n);
            await expect(rewards[ADD](keyOf(node3), await pop(node3, owner.address), snParams(node3), []))
                .to.be.revertedWithCustomError(rewards, "NotGrandfathered");
            await time.increase(3 * 3600);
            await exitNode(node1);
            const [beneficiary, expiry] = await rewards.grandfathered(node1.ed25519);
            expect(beneficiary).to.equal(owner.address);
            expect(expiry).to.equal(BigInt(await time.latest()) + BigInt(WINDOW));
            expect(await rewards.grandfatherWindow()).to.equal(BigInt(WINDOW));
            await expect(rewards.connect(operator)[ADD](keyOf(node1), await pop(node1, operator.address), snParams(node1), []))
                .to.be.revertedWithCustomError(rewards, "NotGrandfathered");
            await register(owner, node1);

            // It stays grandfathered after re-staking: leaving a day before the window ends starts a new
            // window, so it can come back after the first one has passed
            await time.increase(WINDOW - 24 * 3600);
            await exitNode(node1);
            await time.increase(2 * 24 * 3600);
            await register(owner, node1);

            // ...until it misses the window
            await time.increase(3 * 3600);
            await exitNode(node1);
            await time.increase(WINDOW + 24 * 3600);
            await expect(rewards[ADD](keyOf(node1), await pop(node1, owner.address), snParams(node1), []))
                .to.be.revertedWithCustomError(rewards, "NotGrandfathered");
        });

        it("pays signed balances in every token, each up to its limit and the funds not backing stakes", async function () {
            const sesh = await mockERC20.getAddress(), foldToken = await token.getAddress();
            const [low, high] = BigInt(sesh) < BigInt(foldToken) ? [sesh, foldToken] : [foldToken, sesh];
            await expect(updateBalances(contributor.address, ethers.concat([pack(high, 1n), pack(low, 1n)])))
                .to.be.revertedWithCustomError(rewards, "InvalidRewardsList");
            await updateBalances(contributor.address, ethers.concat([pack(low, 100n), pack(high, 100n)]));
            await expect(updateBalances(contributor.address, ethers.concat([pack(low, 100n), pack(high, 99n)])))
                .to.be.revertedWithCustomError(rewards, "RecipientRewardsTooLow");
            expect(await rewards.recipientBalances(contributor.address, foldToken)).to.deep.equal([100n, 0n]);

            // 60 FOLD can be claimed per cycle, and all the SESH here backs node 1's stake
            await rewards.setClaimThreshold(foldToken, 60n);
            await token.transfer(await rewards.getAddress(), 1000n);
            await rewards.connect(contributor)["claimRewards()"]();
            expect(await token.balanceOf(contributor.address)).to.equal(60n);
            expect(await mockERC20.balanceOf(contributor.address)).to.equal(0n);

            await mockERC20.transfer(await rewards.getAddress(), 100n);
            await rewards.connect(contributor).claimTokenRewards(sesh);
            expect(await mockERC20.balanceOf(contributor.address)).to.equal(100n);
            await time.increase(12 * 3600);
            await rewards.connect(contributor)["claimRewards()"]();
            expect(await token.balanceOf(contributor.address)).to.equal(100n);
        });

        it("releases the pool on a claim at most every 12 hours", async function () {
            await token.approve(await pool.getAddress(), foldReq);
            await pool.deposit(token, foldReq);
            await time.increase(3600);
            await expect(rewards.connect(contributor).claimTokenRewards(await token.getAddress())).to.emit(pool, "FundsReleased");
            await expect(rewards.connect(contributor).claimTokenRewards(await token.getAddress())).not.to.emit(pool, "FundsReleased");
        });

        // Takes 4 SESH for 1 FOLD
        const deploySwap = async () => (await ethers.getContractFactory("MockTokenSwap"))
            .deploy(await mockERC20.getAddress(), await token.getAddress(), 10n ** 9n, 4n);

        it("swaps a SESH node's liquidation penalty into FOLD", async function () {
            // A requirement off the 4:1, so the SESH slashed follows the swap's rate, not the SESH requirement
            await rewards.setFoldStakingRequirement(foldReq * 2n);
            const penalty = foldReq * 2n * 2n / 10n;
            const slashed = penalty * 4n / 10n ** 9n;
            const swap = await deploySwap();
            await token.transfer(await rewards.getAddress(), 1000n);
            await time.increase(3 * 3600);

            // No swap, or a swap that can't pay: the liquidation reverts
            await expect(liquidateNode1()).to.be.reverted;
            await expect(rewards.connect(contributor).setSeshSwap(swap))
                .to.be.revertedWithCustomError(rewards, "OwnableUnauthorizedAccount");
            await expect(rewards.setSeshSwap(swap)).to.emit(rewards, "SeshSwapUpdated");
            await expect(liquidateNode1()).to.be.reverted;

            await token.transfer(await swap.getAddress(), penalty);
            await expect(liquidateNode1())
                .to.emit(rewards, "ServiceNodeExitV2").withArgs(1, contributor.address, staking_req - slashed, node1.ed25519, anyValue);
            expect(await token.balanceOf(contributor.address)).to.equal(penalty / 2n);
            expect(await token.balanceOf(await pool.getAddress())).to.equal(penalty / 2n);
            expect(await mockERC20.balanceOf(await swap.getAddress())).to.equal(slashed);
            expect(await mockERC20.balanceOf(await rewards.getAddress())).to.equal(staking_req - slashed);
            expect(await token.balanceOf(await rewards.getAddress())).to.equal(1000n);
            expect(await rewards.totalStaked(await mockERC20.getAddress())).to.equal(0n);
        });

        it("never pays a SESH node's liquidation from its own funds when the swap pays another token", async function () {
            const other = await MockERC20.deploy("Other", "OTHER", foldReq * 100n);
            const swap = await (await ethers.getContractFactory("MockTokenSwap"))
                .deploy(await mockERC20.getAddress(), await other.getAddress(), 10n ** 9n, 4n);
            await other.transfer(await swap.getAddress(), foldReq);
            await rewards.setSeshSwap(swap);
            await token.transfer(await rewards.getAddress(), foldReq);
            await time.increase(3 * 3600);
            await expect(liquidateNode1()).to.be.reverted;

            // Capped, the shares are split from nothing
            await rewards.setFoldStakingRequirement(foldReq * 10n);
            await expect(liquidateNode1())
                .to.emit(rewards, "ServiceNodeExitV2").withArgs(1, contributor.address, 0, node1.ed25519, anyValue);
            expect(await token.balanceOf(contributor.address)).to.equal(0n);
            expect(await token.balanceOf(await rewards.getAddress())).to.equal(foldReq);
        });

        it("caps a SESH node's swapped penalty at the operator's stake", async function () {
            // A 10x requirement makes the SESH for the penalty (2 of 10 parts of it) exceed node 1's whole stake
            await rewards.setFoldStakingRequirement(foldReq * 10n);
            const swap = await deploySwap();
            await rewards.setSeshSwap(swap);
            await token.transfer(await swap.getAddress(), foldReq);
            await time.increase(3 * 3600);
            await expect(liquidateNode1())
                .to.emit(rewards, "ServiceNodeExitV2").withArgs(1, contributor.address, 0, node1.ed25519, anyValue);
            expect(await token.balanceOf(contributor.address)).to.equal(foldReq / 2n);
            expect(await token.balanceOf(await pool.getAddress())).to.equal(foldReq / 2n);
        });

        it("caps the liquidation penalty at the operator's stake", async function () {
            // A 10x requirement makes the penalty (2 of 10 parts of it) exceed node 2's whole stake
            await token.approve(await rewards.getAddress(), foldReq);
            await register(owner, node2, true);
            await rewards.setFoldStakingRequirement(foldReq * 10n);
            await time.increase(3 * 3600);
            await expect(remove(contributor, node2, LIQUIDATE, bls.LIQUIDATE_DST))
                .to.emit(rewards, "ServiceNodeExitV2").withArgs(2, contributor.address, 0, node2.ed25519, anyValue);
            expect(await token.balanceOf(contributor.address)).to.equal(foldReq / 2n);
            expect(await token.balanceOf(await pool.getAddress())).to.equal(foldReq / 2n);
        });

        // Deploys a contribution factory for `contract`
        async function deployFactory(contract = rewards) {
            return upgrades.deployProxy(await linkedFactory(FACTORY), [await contract.getAddress()], LINKED_LIBRARIES);
        }

        // Returns the contribution contract that `tx`, a factory deployment, created
        async function jarOf(tx) {
            return ethers.getContractAt(CONTRIBUTION,
                getContractEvent((await tx.wait()).logs, "NewServiceNodeContributionContractV2").args[0]);
        }

        it("creates contribution contracts in FOLD", async function () {
            const factory = await deployFactory();
            const jar = await jarOf(await factory.connect(operator).deployFOLD(
                keyOf(node2), await pop(node2, operator.address), snParams(node2), [], false));
            expect(await jar.TOKEN()).to.equal(await token.getAddress());
            await token.transfer(operator.address, foldReq);
            await token.connect(operator).approve(await jar.getAddress(), foldReq);
            await expect(jar.connect(operator).contributeFunds(foldReq, operator.address))
                .to.emit(rewards, "NewServiceNodeV3");
            expect(await rewards.stakedInFold(2)).to.be.true;
        });

        it("refuses contributions once the staking requirement has changed", async function () {
            const factory = await deployFactory();
            const jar = await jarOf(await factory.connect(operator).deployFOLD(
                keyOf(node2), await pop(node2, operator.address), snParams(node2), [], false));
            await rewards.setFoldStakingRequirement(foldReq * 2n);
            await token.transfer(operator.address, foldReq);
            await token.connect(operator).approve(await jar.getAddress(), foldReq);
            await expect(jar.connect(operator).contributeFunds(foldReq, operator.address))
                .to.be.revertedWithCustomError(jar, "RewardsContractStakingRequirementChanged")
                .withArgs(foldReq, foldReq * 2n);
        });

        describe("Seeding grandfathered nodes", function () {
            const day = 24n * 3600n;
            const STAKED = 2n ** 64n - 1n;
            const seed = (node, beneficiary, expiry) => ({ ed25519Pubkey: node.ed25519, entry: { beneficiary, expiry } });
            const entryOf = async (node) => [...await rewards.grandfathered(node.ed25519)];

            beforeEach(async function () {
                await mockERC20.transfer(operator.address, staking_req * 2n);
                await mockERC20.connect(operator).approve(await rewards.getAddress(), staking_req * 2n);
                await mockERC20.approve(await rewards.getAddress(), staking_req * 2n);
            });

            it("is only for the owner", async function () {
                await expect(rewards.connect(operator).seedGrandfathered([seed(node2, operator.address, STAKED)]))
                    .to.be.revertedWithCustomError(rewards, "OwnableUnauthorizedAccount")
                    .withArgs(operator.address);
            });

            it("lets a node seeded to expire later register in SESH for the same beneficiary until then", async function () {
                const expiry = BigInt(await time.latest()) + day;
                await rewards.seedGrandfathered([seed(node2, operator.address, expiry)]);
                expect(await entryOf(node2)).to.deep.equal([operator.address, expiry]);

                await expect(rewards[ADD](keyOf(node2), await pop(node2, owner.address), snParams(node2), []))
                    .to.be.revertedWithCustomError(rewards, "NotGrandfathered")
                    .withArgs(node2.ed25519);
                await expect(register(operator, node2)).to.emit(rewards, "NewServiceNodeV3");
                expect(await entryOf(node2)).to.deep.equal([operator.address, STAKED]);
            });

            it("refuses a node seeded to expire once it has expired", async function () {
                const expiry = BigInt(await time.latest()) + day;
                await rewards.seedGrandfathered([seed(node2, operator.address, expiry)]);
                await time.increaseTo(expiry + 1n);
                await expect(rewards.connect(operator)[ADD](keyOf(node2), await pop(node2, operator.address), snParams(node2), []))
                    .to.be.revertedWithCustomError(rewards, "NotGrandfathered")
                    .withArgs(node2.ed25519);
            });

            it("lists a node seeded as staked, registered after the cutoff, when it leaves", async function () {
                // A contract without FOLD registers any node in SESH; FOLD is then added with a
                // cutoff before node 2's registration, as for a node that registered in the
                // deployed contract after the cutoff.
                const fresh = await deployFresh();
                await fresh.start();
                await switchEmpty(fresh);
                rewards = fresh;
                active = [];
                const cutoff = await time.latest();
                await mockERC20.approve(await fresh.getAddress(), staking_req * 2n);
                await register(owner, node2);
                rewards = await upgrades.upgradeProxy(fresh, Rewards, { ...LINKED_LIBRARIES, call: { fn: "initializeV2",
                    args: [await token.getAddress(), foldReq, foldReq * 10n, cutoff] } });
                expect((await rewards.serviceNodes(1)).addedTimestamp).to.be.greaterThan(cutoff);

                await rewards.seedGrandfathered([seed(node2, owner.address, STAKED)]);
                await time.increase(3 * 3600);
                await exitNode(node2);
                expect(await entryOf(node2)).to.deep.equal([owner.address, BigInt(await time.latest()) + BigInt(WINDOW)]);
                await time.increase(BigInt(WINDOW) - day);
                await expect(register(owner, node2)).to.emit(rewards, "NewServiceNodeV3");
            });

            it("lists no node registered after the cutoff that is not seeded as staked when it leaves", async function () {
                const fresh = await deployFresh();
                await fresh.start();
                await switchEmpty(fresh);
                rewards = fresh;
                active = [];
                const cutoff = await time.latest();
                await mockERC20.approve(await fresh.getAddress(), staking_req * 2n);
                await register(owner, node2);
                rewards = await upgrades.upgradeProxy(fresh, Rewards, { ...LINKED_LIBRARIES, call: { fn: "initializeV2",
                    args: [await token.getAddress(), foldReq, foldReq * 10n, cutoff] } });

                await time.increase(3 * 3600);
                await exitNode(node2);
                expect(await entryOf(node2)).to.deep.equal([ethers.ZeroAddress, 0n]);
            });

            it("overwrites an entry, and cancels it with an expiry of zero", async function () {
                const expiry = BigInt(await time.latest()) + day;
                await rewards.seedGrandfathered([seed(node2, operator.address, expiry)]);
                await rewards.seedGrandfathered([seed(node2, owner.address, expiry + day)]);
                expect(await entryOf(node2)).to.deep.equal([owner.address, expiry + day]);
                await rewards.seedGrandfathered([seed(node2, owner.address, 0n)]);
                expect(await entryOf(node2)).to.deep.equal([owner.address, 0n]);
                await expect(rewards[ADD](keyOf(node2), await pop(node2, owner.address), snParams(node2), []))
                    .to.be.revertedWithCustomError(rewards, "NotGrandfathered")
                    .withArgs(node2.ed25519);
            });

            it("seeds several entries in one call", async function () {
                const expiry = BigInt(await time.latest()) + day;
                const node4 = setup.testNode(4);
                await rewards.seedGrandfathered([
                    seed(node2, operator.address, expiry),
                    seed(node3, owner.address, STAKED),
                    seed(node4, contributor.address, expiry + 1n),
                ]);
                expect(await entryOf(node2)).to.deep.equal([operator.address, expiry]);
                expect(await entryOf(node3)).to.deep.equal([owner.address, STAKED]);
                expect(await entryOf(node4)).to.deep.equal([contributor.address, expiry + 1n]);
                await expect(register(operator, node2)).to.emit(rewards, "NewServiceNodeV3");
            });
        });

        describe("Contribution contracts", function () {
            const day = 24 * 3600;
            const quarter = staking_req / 4n;
            let factory, Jar, other;

            beforeEach(async function () {
                other = (await ethers.getSigners())[3];
                factory = await deployFactory();
                Jar = await ethers.getContractFactory(CONTRIBUTION);
                for (const signer of [operator, contributor, other])
                    await mockERC20.transfer(signer.address, staking_req);
            });

            // A SESH contribution contract, for node 1 unless another node is given
            async function deployJar(signer, manualFinalize = false, node = node1) {
                return jarOf(await factory.connect(signer).deploySESH(
                    keyOf(node), await pop(node, signer.address), snParams(node), [], manualFinalize));
            }

            async function contribute(jar, signer, amount, beneficiary = ethers.ZeroAddress) {
                await mockERC20.connect(signer).approve(await jar.getAddress(), amount);
                return jar.connect(signer).contributeFunds(amount, beneficiary);
            }

            // Node 1 was registered before the cutoff, so leaving lists it for its operator's
            // beneficiary, `owner`, for the grandfather window
            async function exitNode1() {
                await time.increase(3 * 3600);
                await exitNode(node1);
            }

            it("refuses a FOLD contract until FOLD is set", async function () {
                const fresh = await deployFresh();
                await switchEmpty(fresh);
                const freshFactory = await deployFactory(fresh);
                await expect(freshFactory.connect(operator).deployFOLD(
                    keyOf(node2), await pop(node2, operator.address, fresh), snParams(node2), [], false))
                    .to.be.revertedWithCustomError(Jar, "FoldTokenNotSet");

                // Without it, SESH takes any node
                await expect(freshFactory.connect(operator).deploySESH(
                    keyOf(node2), await pop(node2, operator.address, fresh), snParams(node2), [], false))
                    .to.emit(freshFactory, "NewServiceNodeContributionContractV2");
            });

            it("refuses a SESH contract for a node that isn't grandfathered", async function () {
                // Node 2 was never staked, then is staked in FOLD
                await expect(deployJar(operator, false, node2))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node2.ed25519);
                await token.approve(await rewards.getAddress(), foldReq);
                await register(owner, node2, true);
                await expect(deployJar(operator, false, node2))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node2.ed25519);

                // Node 1 is listed only once it leaves
                await expect(deployJar(operator))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node1.ed25519);
                await exitNode1();

                // The operator can't switch the contract to a node that isn't listed
                const jar = await deployJar(operator);
                const pop3 = await pop(node3, operator.address);
                await expect(jar.connect(operator).updatePubkeys(keyOf(node3), pop3, node3.ed25519, 0, 0))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node3.ed25519);
                await expect(jar.connect(operator).resetUpdateAndContribute(keyOf(node3), pop3, snParams(node3), [], false, ethers.ZeroAddress, 0))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node3.ed25519);

                // Once its window has passed, node 1 can't come back either
                await time.increase(WINDOW + day);
                await expect(deployJar(operator))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node1.ed25519);
            });

            it("registers a grandfathered node through a contribution contract", async function () {
                await exitNode1();
                const jar = await deployJar(owner);
                await contribute(jar, owner, quarter);
                const fill = await contribute(jar, contributor, staking_req - quarter);
                await expect(fill).to.emit(rewards, "NewServiceNodeV3");
                await expect(fill).not.to.emit(jar, "RefundedNotGrandfathered");
                expect(await jar.status()).to.equal(3n); // Finalized
                const [, expiry] = await rewards.grandfathered(node1.ed25519);
                expect(expiry).to.equal(2n ** 64n - 1n);
            });

            it("only lets the operator stake for the listed beneficiary", async function () {
                await exitNode1();
                const jar = await deployJar(operator);
                await expect(contribute(jar, operator, quarter))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node1.ed25519);
                await contribute(jar, operator, quarter, owner.address);
                await expect(jar.connect(operator).updateBeneficiary(operator.address))
                    .to.be.revertedWithCustomError(Jar, "NotGrandfathered").withArgs(node1.ed25519);

                // Other contributors choose their own
                await contribute(jar, contributor, quarter);
                await jar.connect(contributor).updateBeneficiary(other.address);
            });

            it("refunds everyone when the node's window runs out while the contract fills", async function () {
                await exitNode1();
                const jar = await deployJar(owner);
                const balances = () => Promise.all([owner, contributor, other].map(s => mockERC20.balanceOf(s.address)));
                const before = await balances();
                await contribute(jar, owner, quarter);
                await time.increase(WINDOW + day);

                // Contributions are still taken, so the one that fills the contract refunds everyone
                await contribute(jar, contributor, quarter);
                const nodes = await rewards.totalNodes();
                const fill = await contribute(jar, other, staking_req - 2n * quarter);
                await expect(fill).to.emit(jar, "RefundedNotGrandfathered").withArgs(node1.ed25519);
                await expect(fill).to.emit(jar, "Reset");
                await expect(fill).not.to.emit(jar, "Finalized");
                await expect(fill).not.to.emit(rewards, "NewServiceNodeV3");
                expect(await balances()).to.deep.equal(before);
                expect(await mockERC20.balanceOf(await jar.getAddress())).to.equal(0n);
                expect(await jar.status()).to.equal(0n); // WaitForOperatorContrib
                expect(await rewards.totalNodes()).to.equal(nodes);
            });

            it("refunds everyone when a full contract is finalized after the node's window", async function () {
                await exitNode1();
                const jar = await deployJar(owner, true);
                await contribute(jar, owner, quarter);
                await contribute(jar, contributor, staking_req - quarter);
                expect(await jar.status()).to.equal(2n); // WaitForFinalized
                await time.increase(WINDOW + day);
                const contributed = await mockERC20.balanceOf(contributor.address);
                const finalize = await jar.connect(owner).finalize();
                await expect(finalize).to.emit(jar, "RefundedNotGrandfathered").withArgs(node1.ed25519);
                await expect(finalize).to.emit(jar, "Reset");
                expect(await mockERC20.balanceOf(contributor.address)).to.equal(contributed + staking_req - quarter);
                expect(await mockERC20.balanceOf(await jar.getAddress())).to.equal(0n);
            });

            it("refunds everyone when FOLD is set while a SESH contract fills", async function () {
                const fresh = await deployFresh();
                await fresh.start();
                await switchEmpty(fresh);
                const freshFactory = await deployFactory(fresh);
                const jar = await jarOf(await freshFactory.connect(operator).deploySESH(
                    keyOf(node2), await pop(node2, operator.address, fresh), snParams(node2), [], false));
                const before = await mockERC20.balanceOf(operator.address);
                await contribute(jar, operator, quarter);

                await upgrades.upgradeProxy(fresh, Rewards, { ...LINKED_LIBRARIES, call: { fn: "initializeV2",
                    args: [await token.getAddress(), foldReq, foldReq * 10n, await time.latest()] } });
                const fill = await contribute(jar, contributor, staking_req - quarter);
                await expect(fill).to.emit(jar, "RefundedNotGrandfathered").withArgs(node2.ed25519);
                await expect(fill).to.emit(jar, "Reset");
                expect(await mockERC20.balanceOf(operator.address)).to.equal(before);
                expect(await mockERC20.balanceOf(await jar.getAddress())).to.equal(0n);
            });

            it("can still be emptied by hand once the node can't register", async function () {
                await exitNode1();
                const jar = await deployJar(owner);
                await contribute(jar, owner, quarter);
                await contribute(jar, contributor, quarter);
                await time.increase(WINDOW + day);
                await jar.connect(contributor).withdrawContribution();
                const reset = await jar.connect(owner).reset();
                await expect(reset).to.emit(jar, "Reset");
                await expect(reset).not.to.emit(jar, "RefundedNotGrandfathered");
                expect(await mockERC20.balanceOf(await jar.getAddress())).to.equal(0n);
            });
        });
    });

    describe("The point at infinity as a BN254 key or signature", function () {
        const update = "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])";
        const validate =
            "validateProofOfPossession((uint256,uint256),(uint256,uint256,uint256,uint256),address,uint256)";
        const exit = "exitBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";
        const liquidate =
            "liquidateBLSPublicKeyWithSignature((uint256,uint256),uint256,(uint256,uint256,uint256,uint256),uint64[])";
        const infinitySignature = { sigs0: 0, sigs1: 0, sigs2: 0, sigs3: 0 };
        const infinityKey = { X: 0, Y: 0 };

        beforeEach(async function () {
            await serviceNodeRewards.start();
        });

        it("rejects an all-zero signature of a reward update when there are no nodes", async function () {
            expect(await serviceNodeRewards.totalNodes()).to.equal(0);
            await expect(serviceNodeRewards[update](owner.address, 1, infinitySignature, []))
                .to.be.revertedWithCustomError(serviceNodeRewards, "InvalidBLSSignature")
                .withArgs([0, 0]);
        });

        it("rejects an all-zero proof of possession of the zero key", async function () {
            await expect(
                serviceNodeRewards[validate](infinityKey, infinitySignature, owner.address, 1),
            ).to.be.revertedWithCustomError(serviceNodeRewards, "InvalidBLSProofOfPossession");
        });

        it("cannot reach a signed exit or liquidation when there are no nodes", async function () {
            for (const fn of [exit, liquidate]) {
                await expect(serviceNodeRewards[fn](infinityKey, 0, infinitySignature, []))
                    .to.be.revertedWithCustomError(serviceNodeRewards, "BLSPubkeyDoesNotExist");
            }
        });
    });

    describe("Counting signers", function () {
        it("counts no signers when more non-signers are listed than there are nodes", async function () {
            await serviceNodeRewards.start();
            await setup.registerBN254Nodes(serviceNodeRewards, mockERC20, await setup.bn254Hasher(), owner, [0, 1, 2, 3]);
            const sig = { sigs0: 1, sigs1: 2, sigs2: 3, sigs3: 4 };
            const update = "updateRewardsBalance(address,uint256,(uint256,uint256,uint256,uint256),uint64[])";
            // 4 nodes allow one non-signer, so 3 signers are required.
            await expect(serviceNodeRewards[update](owner.address, 1, sig, [1, 2, 3, 4, 5]))
                .to.be.revertedWithCustomError(serviceNodeRewards, "InsufficientBLSSignatures")
                .withArgs(0, 3);
        });
    });

    describe("Rederiving the aggregate public key", function () {
        // The storage slots of `_aggregatePubkey`'s X and Y in the contract's storage layout.
        const AGGREGATE_X_SLOT = 19;
        const AGGREGATE_Y_SLOT = 20;

        it("resets a stale aggregate when there are no nodes", async function () {
            // A stale aggregate cannot arise through the contract's functions, which keep it in step
            // with the node list, so this writes one, the G1 generator, directly into storage.
            const address = await serviceNodeRewards.getAddress();
            for (const [slot, value] of [[AGGREGATE_X_SLOT, 1], [AGGREGATE_Y_SLOT, 2]]) {
                await network.provider.send("hardhat_setStorageAt", [
                    address,
                    ethers.toQuantity(slot),
                    ethers.toBeHex(value, 32),
                ]);
            }
            expect(await serviceNodeRewards.aggregatePubkey()).to.deep.equal([1n, 2n]);
            expect(await serviceNodeRewards.totalNodes()).to.equal(0);

            await (await serviceNodeRewards.rederiveTotalNodesAndAggregatePubkey()).wait();
            expect(await serviceNodeRewards.aggregatePubkey()).to.deep.equal([0n, 0n]);
            expect(await serviceNodeRewards.totalNodes()).to.equal(0);
        });
    });
});
