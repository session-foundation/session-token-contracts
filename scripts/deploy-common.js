// We require the Hardhat Runtime Environment explicitly here. This is optional
// but useful for running the script in a standalone fashion through `node <script>`.
//
// You can also run a script with `npx hardhat run <script>`. If you do that, Hardhat
// will compile your contracts, add the Hardhat Runtime Environment's members to the
// global scope, and execute the script.
const hre = require("hardhat");
const chalk = require('chalk')
const { LINKED_LIBRARIES } = require('./linking');

async function deployTestnetContracts(tokenName, tokenSymbol, args = {}, verify = true, local_devnet = false) {
    args.TOKEN_NAME   = tokenName;
    args.TOKEN_SYMBOL = tokenSymbol;
    args.local_devnet = local_devnet;
    return deployContracts(args, verify);
}

async function deployContracts(args = {}, verify = true) {
    const networkName = hre.network.name;
    console.log("Deploying contracts to:", networkName);

    if (verify) {
        let apiKey;
        if (typeof hre.config.etherscan?.apiKey === 'object') {
            apiKey = hre.config.etherscan.apiKey[networkName];
        } else {
            apiKey = hre.config.etherscan?.apiKey;
        }
        if (!apiKey || apiKey == "") {
            console.error(chalk.red("Error: API key for contract verification is missing."));
            console.error("Please set it in your Hardhat configuration under 'etherscan.apiKey'.");
            process.exit(1); // Exit with an error code
        }
    }
    const TOKEN_NAME     = args.TOKEN_NAME     || "SESH Token";
    const TOKEN_SYMBOL   = args.TOKEN_SYMBOL   || "SESH";
    const SESH_UNIT = args.SESH_UNIT || 1_000000000n;
    const SUPPLY = args.SUPPLY || 240_000_000n * SESH_UNIT;
    const POOL_INITIAL = args.POOL_INITIAL || 40_000_000n * SESH_UNIT;
    const STAKING_REQ = args.STAKING_REQ || 20_000n * SESH_UNIT;
    const TOKEN_ADDRESS  = args.TOKEN_ADDRESS  || "";
    const local_devnet = args.local_devnet || false;
    const mainnet = args.mainnet || false;

    MockERC20 = await ethers.getContractFactory("MockERC20");
    tokenContract = null
    if (TOKEN_ADDRESS) {
        tokenContract = await MockERC20.attach(TOKEN_ADDRESS);
    } else {
        try { // Deploy a mock ERC20 token
            tokenContract = await MockERC20.deploy(TOKEN_NAME, TOKEN_SYMBOL, SUPPLY);
        } catch (error) {
            console.error("Failed to deploy Testnet contracts, error when deploying MockERC20 contract:", error);
            return;
        }
    }

    // A second account, on a network that has one, deploys the linked libraries of the rewards
    // contract and the contribution factory, so that the libraries do not use up the owner's
    // nonces.  The contracts that the owner deploys then keep the addresses that they had before
    // the libraries existed: a local devnet and the C++ tests expect the rewards contract at its
    // address.
    const signers = await ethers.getSigners();
    [owner] = signers;
    const libraryDeployer = signers[1] ?? owner;

    // The pool's beneficiary is set below, once ServiceNodeRewards exists
    const rewardPoolFactoryName = mainnet ? "contracts/RewardRatePool.sol:RewardRatePool" : "TestnetRewardRatePool";
    RewardRatePool = await ethers.getContractFactory(rewardPoolFactoryName);
    rewardRatePool = await upgrades.deployProxy(RewardRatePool, [ethers.ZeroAddress, await tokenContract.getAddress()]);

    await tokenContract.transfer(rewardRatePool, POOL_INITIAL);

    // Deploy the ServiceNodeRewards contract.  The contracts under contracts/test/legacy have the
    // same names as the current contracts, so those names have to be given in full.
    let serviceNodeRewardsDeployContract;
    if (mainnet) {
        serviceNodeRewardsDeployContract = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
    } else {
        serviceNodeRewardsDeployContract = local_devnet ? "LocalDevnetServiceNodeRewards" : "TestnetServiceNodeRewards";
    }

    // The rewards contract verifies signatures and maintains its node list through a linked
    // library, which keeps the contract under the code size limit, so the library has to be
    // deployed before the contract.
    const rewardsLib = await (await ethers.getContractFactory("ServiceNodeRewardsLib", libraryDeployer)).deploy();
    await rewardsLib.waitForDeployment();
    const rewardsLibraries = { ServiceNodeRewardsLib: await rewardsLib.getAddress() };

    ServiceNodeRewardsMaster = await ethers.getContractFactory(serviceNodeRewardsDeployContract, { libraries: rewardsLibraries });

    serviceNodeRewards = await upgrades.deployProxy(ServiceNodeRewardsMaster,[
        await tokenContract.getAddress(),  // token address
        await rewardRatePool.getAddress(), // foundation pool address
        STAKING_REQ,                       // staking requirement
        10,                                // max contributors
        3,                                 // liquidator reward ratio
        17,                                // pool share of liquidation ratio
        9980                               // recipient ratio
    ], LINKED_LIBRARIES);
    await serviceNodeRewards.waitForDeployment();

    // The contribution factory deploys contribution contracts through a linked library, which
    // holds their code because the factory cannot hold it within the code size limit.
    const contributionDeployer = await (await ethers.getContractFactory("ServiceNodeContributionDeployer", libraryDeployer)).deploy();
    await contributionDeployer.waitForDeployment();
    const factoryLibraries = { ServiceNodeContributionDeployer: await contributionDeployer.getAddress() };

    snContributionContractFactory = await ethers.getContractFactory("contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory",
                                                                    { libraries: factoryLibraries });
    snContributionFactory         = await upgrades.deployProxy(snContributionContractFactory,
                                                               [await serviceNodeRewards.getAddress()],
                                                               LINKED_LIBRARIES);
    await snContributionFactory.waitForDeployment();

    await (await rewardRatePool.setBeneficiary(serviceNodeRewards)).wait();

    console.log(
        '  ',
        chalk.cyan(`ERC20 Contract`),
        'deployed to:',
        chalk.greenBright(await tokenContract.getAddress()),
    )
    console.log(
        '  ',
        chalk.cyan(`Service Node Rewards Library`),
        'deployed to:',
        chalk.greenBright(rewardsLibraries.ServiceNodeRewardsLib),
    )
    console.log(
        '  ',
        chalk.cyan(`Service Node Rewards Contract`),
        'deployed to:',
        chalk.greenBright(await serviceNodeRewards.getAddress()),
    )
    console.log(
        '  ',
        chalk.cyan(`Reward Rate Pool Contract`),
        'deployed to:',
        chalk.greenBright(await rewardRatePool.getAddress()),
    )
    console.log(
        '  ',
        chalk.cyan(`Service Node Contribution Deployer Library`),
        'deployed to:',
        chalk.greenBright(factoryLibraries.ServiceNodeContributionDeployer),
    )
    console.log(
        '  ',
        chalk.cyan(`Service Node Contribution Factory Contract`),
        'deployed to:',
        chalk.greenBright(await snContributionFactory.getAddress()),
    )

    if (verify) {
      // Add verify task runners
      console.log("\nVerifying contracts...");

      if (!args.TOKEN_ADDRESS) {
          console.log(chalk.yellow("\n--- Verifying mockERC20 ---\n"));
          tokenContract.waitForDeployment();
          try {
              await hre.run("verify:verify", {
                  address: await tokenContract.getAddress(),
                  constructorArguments: [TOKEN_NAME, TOKEN_SYMBOL, SUPPLY],
                  contract: "contracts/test/MockERC20.sol:MockERC20",
                  force: true,
              });
          } catch (error) {}
      }

      console.log(chalk.yellow("\n--- Verifying rewardRatePool ---\n"));
      rewardRatePool.waitForDeployment();
      try {
          await hre.run("verify:verify", {
              address: await rewardRatePool.getAddress(),
              constructorArguments: [],
              force: true,
          });
      } catch (error) {}

      console.log(chalk.yellow("\n--- Verifying ServiceNodeRewardsLib ---\n"));
      try {
          await hre.run("verify:verify", {
              address: rewardsLibraries.ServiceNodeRewardsLib,
              constructorArguments: [],
              force: true,
          });
      } catch (error) {}

      console.log(chalk.yellow("\n--- Verifying serviceNodeRewards ---\n"));
      serviceNodeRewards.waitForDeployment();
      try {
          await hre.run("verify:verify", {
              address: await serviceNodeRewards.getAddress(),
              constructorArguments: [],
              libraries: rewardsLibraries,
              force: true,
          });
      } catch (error) {}

      console.log(chalk.yellow("\n--- Verifying ServiceNodeContributionDeployer ---\n"));
      try {
          await hre.run("verify:verify", {
              address: factoryLibraries.ServiceNodeContributionDeployer,
              constructorArguments: [],
              force: true,
          });
      } catch (error) {}

      console.log(chalk.yellow("\n--- Verifying snContributionFactory ---\n"));
      snContributionFactory.waitForDeployment();
      try {
          await hre.run("verify:verify", {
              address: await snContributionFactory.getAddress(),
              constructorArguments: [],
              libraries: factoryLibraries,
              force: true,
          });
      } catch (error) {}

      console.log("Contract verification complete.");
    }
}

module.exports = function() {
    this.deployTestnetContracts = deployTestnetContracts;
    this.deployContracts = deployContracts;
};
