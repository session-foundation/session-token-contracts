require("./deploy-common.js")();

async function main() {
    await deployTestnetContracts("SESH Token (devnet v4)", "DEVSESH4",
        { STAKING_REQ: 25_000n * 1_000000000n }, /*verify=*/ false);

    const fold = await (await ethers.getContractFactory("MockERC20")).deploy(
        "FOLD (devnet)", "DEVFOLD", 1_000_000_000n, 18);
    await fold.waitForDeployment();
    console.log("   FOLD token deployed to:", await fold.getAddress());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
