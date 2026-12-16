const { expect } = require("chai");
const { ethers, artifacts } = require("hardhat");

// The copies under contracts/test/legacy stand in for the contracts deployed on mainnet, so that
// the upgrade tests start from the code that is actually deployed.  They are built with solc
// 0.8.30, paris, and OpenZeppelin 5.0.2 through the openzeppelin-*-5.0.2 package aliases, as the
// deployed contracts were, while the current contracts use a newer OpenZeppelin.
//
// The code of the rewards implementation behind the mainnet proxy
// 0xC2B9fC251aC068763EbDfdecc792E3352E351c00 on Arbitrum One, at
// 0x40D1C84FcF7e18792b0431da2f744a6f0b664D46, as read from the chain.
const MAINNET_REWARDS_CODE = {
    size: 22610,
    keccak256: "0x233cbc7522299918f639aa4965b708a2edd455de1acae04dff5e109ac3d6aa09",
};

describe("Copies of the deployed contracts", function () {
    it("build the rewards contract byte for byte as the implementation deployed on mainnet", async function () {
        const { deployedBytecode } = await artifacts.readArtifact("contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards");
        expect(ethers.dataLength(deployedBytecode)).to.equal(MAINNET_REWARDS_CODE.size);
        expect(ethers.keccak256(deployedBytecode)).to.equal(MAINNET_REWARDS_CODE.keccak256);
    });

    it("are built against OpenZeppelin 5.0.2", async function () {
        const buildInfo = await artifacts.getBuildInfo("contracts/test/legacy/ServiceNodeRewards.sol:ServiceNodeRewards");
        const openzeppelin = Object.keys(buildInfo.input.sources).filter((source) => /openzeppelin/.test(source));
        expect(openzeppelin).to.not.be.empty;
        for (const source of openzeppelin) expect(source).to.match(/^openzeppelin-contracts(-upgradeable)?-5\.0\.2\//);
    });
});
