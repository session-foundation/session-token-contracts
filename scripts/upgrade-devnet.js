const { ethers, upgrades } = require('hardhat');
const chalk = require('chalk')
const { linkedFactory, LINKED_LIBRARIES } = require('./linking');

async function main () {
  const networkName = hre.network.name;
  console.log("Upgrading contracts on:", networkName);

  //Ensure we have API key to verify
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

  const sn_rewards_factory = await linkedFactory('contracts/ServiceNodeRewards.sol:ServiceNodeRewards');
  console.log('Upgrading SN rewards proxy...');
  // SESH only: no new token yet
  serviceNodeRewards = await upgrades.upgradeProxy('0x3433798131A72d99C5779E2B4998B17039941F7b', sn_rewards_factory, {
      ...LINKED_LIBRARIES,
      call: { fn: 'initializeV2', args: [ethers.ZeroAddress, 0, 0, 0] },
  });
  console.log('SN rewards upgraded');

  // The rewards contract calls the v2 pool, so the pool is upgraded with it
  const pool_factory = await ethers.getContractFactory('TestnetRewardRatePool');
  await upgrades.upgradeProxy(await serviceNodeRewards.foundationPool(), pool_factory, { call: 'initializeV2' });
  console.log('Reward pool upgraded');

  console.log("\nVerifying contracts...");

  console.log(chalk.yellow("\n--- Verifying serviceNodeRewards ---\n"));
  serviceNodeRewards.waitForDeployment();
  try {
      await hre.run("verify:verify", {
          address: await serviceNodeRewards.getAddress(),
          constructorArguments: [],
          force: true,
      });
  } catch (error) {}
}
main();
