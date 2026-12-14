const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { linkedFactory, LINKED_LIBRARIES } = require("../../scripts/linking");
const bn254 = require("./bn254.js");
const setup = require("./rewardsSetup.js");

// addBLSPublicKey is overloaded with a BLS12-381 version taking the same number of arguments, so
// ethers needs the full signature.
const ADD = "addBLSPublicKey((uint256,uint256),(uint256,uint256,uint256,uint256),(uint256,uint256,uint256,uint16),((address,address),uint256)[])";

describe("TestnetServiceNodeRewards Contract Tests", function () {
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

        serviceNodeRewards = await upgrades.deployProxy(await linkedFactory("TestnetServiceNodeRewards"),
            [ await mockERC20.getAddress(),    // token address
            await foundationPool.getAddress(), // foundation pool address
            staking_req,                       // testnet staking requirement
            10,                                // max contributors
            1,                                 // liquidator reward ratio
            1,                                 // pool share of liquidation ratio
            8                                  // recipient ratio
            ], LINKED_LIBRARIES);
    });

    it("Register and test the admin exit", async function () {
        // A node whose operator is another account than the one that registers and stakes it
        const node = setup.testNode(1);
        const operator = "0x66d801a70615979d82c304b7db374d11c232db66";
        const hasher = await setup.bn254Hasher();
        await serviceNodeRewards.connect(owner).start();
        const pop = await bn254.proofOfPossession(hasher, serviceNodeRewards, node.bn254Sk, operator, node.ed25519);
        await mockERC20.approve(await serviceNodeRewards.getAddress(), staking_req);
        await serviceNodeRewards[ADD](bn254.pubkey(node.bn254Sk), pop, [node.ed25519, 0, 0, 0],
                                      [{ staker: { addr: operator, beneficiary: operator }, stakedAmount: staking_req }]);
        expect(await serviceNodeRewards.totalNodes()).to.equal(1);
        const { X, Y } = bn254.pubkey(node.bn254Sk);
        expect(await serviceNodeRewards.aggregatePubkey()).to.deep.equal([X, Y]);
        const sn = await serviceNodeRewards.serviceNodes(1);
        expect(sn.blsPubkey).to.deep.equal([X, Y]);
        expect(sn.deposit).to.equal(staking_req);
        expect(sn.contributors).to.deep.equal([[[ethers.getAddress(operator), ethers.getAddress(operator)], staking_req]]);

        await serviceNodeRewards.connect(owner).requestExitNodeBySNID([1])
        await serviceNodeRewards.connect(owner).exitNodeBySNID([1])
        expect(await serviceNodeRewards.totalNodes()).to.equal(0);
    });
});

