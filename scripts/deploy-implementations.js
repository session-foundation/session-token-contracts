const { ethers, upgrades } = require('hardhat');
const { linkedFactory, LINKED_LIBRARIES } = require('./linking');

// Prepares the upgrade of the deployed ServiceNodeRewards, RewardRatePool and
// ServiceNodeContributionFactory proxies to this checkout's contracts, for an owner that cannot run
// hardhat (a multisig):
//
//  1. Checks each new implementation's storage layout against the one its proxy runs now (as
//     recorded in this checkout's .openzeppelin manifest for the network), then deploys the
//     implementations and the libraries they link. Any funded account can do this; the proxies are
//     not touched.
//  2. Prints the transactions the owner must then execute, in order, each as the address to call
//     and its calldata: the three upgrades, then listing the new token in the pool, stopping SESH's
//     pool payouts, and setting the SESH swap.
//
// The upgraded rewards contract calls the upgraded pool, and the upgraded factory's contribution
// contracts call the upgraded rewards contract, so the owner should execute the list as one batch.
//
//   npx hardhat run scripts/deploy-implementations.js --network <network>
//
// Environment:
//   SN_REWARDS                     the ServiceNodeRewards proxy
//   FACTORY                        the ServiceNodeContributionFactory proxy
//   NEW_TOKEN                      the token new nodes stake
//   NEW_TOKEN_STAKING_REQUIREMENT  its staking requirement, in atomic units
//   NEW_TOKEN_CLAIM_THRESHOLD      the most of it claimable per claim cycle, in atomic units
//   NEW_TOKEN_POOL_RATE            its pool payout rate (see RewardRatePool.Currency)
//   GRANDFATHER_CUTOFF             unix time before which registered nodes may re-stake SESH
//   SESH_SWAP                      the swap that turns a SESH liquidation penalty into the new token
//   REWARDS_CONTRACT, POOL_CONTRACT  optional contract names to deploy, for networks that run the
//                                  Testnet variants (default ServiceNodeRewards, RewardRatePool)

function env(name) {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} must be set`);
  return value;
}

const PROXY_ADMIN = new ethers.Interface([
  'function upgradeAndCall(address proxy, address implementation, bytes data) payable',
]);

async function upgradeTx(description, proxy, implementation, data) {
  return {
    description,
    to: await upgrades.erc1967.getAdminAddress(proxy),
    data: PROXY_ADMIN.encodeFunctionData('upgradeAndCall', [proxy, implementation, data]),
  };
}

async function main() {
  const rewardsProxy = ethers.getAddress(env('SN_REWARDS'));
  const factoryProxy = ethers.getAddress(env('FACTORY'));
  const newToken = ethers.getAddress(env('NEW_TOKEN'));
  const requirement = BigInt(env('NEW_TOKEN_STAKING_REQUIREMENT'));
  const claimThreshold = BigInt(env('NEW_TOKEN_CLAIM_THRESHOLD'));
  const poolRate = BigInt(env('NEW_TOKEN_POOL_RATE'));
  const cutoff = BigInt(env('GRANDFATHER_CUTOFF'));
  const swap = ethers.getAddress(env('SESH_SWAP'));
  for (const [name, address] of [['NEW_TOKEN', newToken], ['SESH_SWAP', swap]])
    if ((await ethers.provider.getCode(address)) === '0x')
      throw new Error(`${name} ${address} is not a contract on this network`);

  const rewardsFactory = await linkedFactory(process.env.REWARDS_CONTRACT || 'contracts/ServiceNodeRewards.sol:ServiceNodeRewards');
  const poolFactory = await ethers.getContractFactory(process.env.POOL_CONTRACT || 'RewardRatePool');
  const factoryFactory = await linkedFactory('contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory');

  const rewards = rewardsFactory.attach(rewardsProxy);
  const poolProxy = await rewards.foundationPool();
  const sesh = await rewards.designatedToken();

  const rewardsImpl = await upgrades.prepareUpgrade(rewardsProxy, rewardsFactory, LINKED_LIBRARIES);
  const poolImpl = await upgrades.prepareUpgrade(poolProxy, poolFactory);
  const factoryImpl = await upgrades.prepareUpgrade(factoryProxy, factoryFactory, LINKED_LIBRARIES);

  const transactions = [
    await upgradeTx(
      `ServiceNodeRewards: upgrade to ${rewardsImpl} and initializeV2(${newToken}, ${requirement}, ${claimThreshold}, ${cutoff})`,
      rewardsProxy, rewardsImpl,
      rewardsFactory.interface.encodeFunctionData('initializeV2', [newToken, requirement, claimThreshold, cutoff])),
    await upgradeTx(
      `RewardRatePool: upgrade to ${poolImpl} and initializeV2()`,
      poolProxy, poolImpl, poolFactory.interface.encodeFunctionData('initializeV2')),
    await upgradeTx(
      `ServiceNodeContributionFactory: upgrade to ${factoryImpl}`,
      factoryProxy, factoryImpl, '0x'),
    {
      description: `RewardRatePool.addCurrency(${newToken}, ${poolRate})`,
      to: poolProxy,
      data: poolFactory.interface.encodeFunctionData('addCurrency', [newToken, poolRate]),
    },
    {
      description: `RewardRatePool.setPayoutRate(${sesh}, 0)`,
      to: poolProxy,
      data: poolFactory.interface.encodeFunctionData('setPayoutRate', [sesh, 0]),
    },
    {
      description: `ServiceNodeRewards.setSeshSwap(${swap})`,
      to: rewardsProxy,
      data: rewardsFactory.interface.encodeFunctionData('setSeshSwap', [swap]),
    },
  ];

  console.log(JSON.stringify({
    owner: await (await ethers.getContractAt(['function owner() view returns (address)'], transactions[0].to)).owner(),
    implementations: { rewards: rewardsImpl, pool: poolImpl, factory: factoryImpl },
    transactions,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
