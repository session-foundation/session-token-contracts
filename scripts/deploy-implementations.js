const hre = require('hardhat');
const { ethers, upgrades } = hre;
const { deployLinkedLibraries, LINKED_LIBRARIES } = require('./linking');

// Prepares the upgrade of the deployed ServiceNodeRewards, RewardRatePool and
// ServiceNodeContributionFactory proxies to this checkout's contracts, for an owner that cannot run
// hardhat (a multisig):
//
//  1. Checks each new implementation's storage layout against the one its proxy runs now (as
//     recorded in this checkout's .openzeppelin manifest for the network), then deploys the
//     implementations and the libraries they link. Any funded account can do this; the proxies are
//     not touched.
//  2. Prints, as JSON, the addresses of the libraries and the implementations, and the transactions
//     the owner must then execute, in order, each as the address to call and its calldata: the
//     three upgrades, then listing the new token in the pool, stopping SESH's pool payouts, and
//     setting the SESH swap.
//  3. Verifies the libraries and the implementations on the network's block explorer.  A failed
//     verification does not stop the others; each failure is reported at the end with what is
//     needed to repeat it by hand.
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
//   SKIP_VERIFY=1                  do not verify on the explorer, for networks that have none, such
//                                  as a private devnet

const FACTORY_NAME = 'contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory';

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

/** Returns the fully qualified name of the contract that `name` refers to. */
async function fullName(name) {
  const { sourceName, contractName } = await hre.artifacts.readArtifact(name);
  return `${sourceName}:${contractName}`;
}

/**
 * Deploys the libraries and the implementations for the upgrade described by `config` (the
 * environment settings above, parsed: rewardsProxy, factoryProxy, newToken, requirement,
 * claimThreshold, poolRate, cutoff, swap, and optionally rewardsContract and poolContract), and
 * returns the plan:
 *
 * - `owner`: the owner of the proxies' ProxyAdmin, which must execute `transactions`;
 * - `libraries`: the address of each deployed library, by fully qualified name;
 * - `implementations`: the address of each implementation;
 * - `transactions`: the owner's transactions, in order;
 * - `verifications`: what explorer verification needs for each library and implementation: its
 *   address, its fully qualified name, the libraries it links and its constructor arguments.
 */
async function prepareUpgrades(config) {
  for (const [name, address] of [['NEW_TOKEN', config.newToken], ['SESH_SWAP', config.swap]])
    if ((await ethers.provider.getCode(address)) === '0x')
      throw new Error(`${name} ${address} is not a contract on this network`);

  const rewardsName = await fullName(config.rewardsContract || 'contracts/ServiceNodeRewards.sol:ServiceNodeRewards');
  const poolName = await fullName(config.poolContract || 'contracts/RewardRatePool.sol:RewardRatePool');

  const rewardsLibraries = await deployLinkedLibraries(rewardsName);
  const factoryLibraries = await deployLinkedLibraries(FACTORY_NAME);
  const rewardsFactory = await ethers.getContractFactory(rewardsName, { libraries: rewardsLibraries });
  const poolFactory = await ethers.getContractFactory(poolName);
  const factoryFactory = await ethers.getContractFactory(FACTORY_NAME, { libraries: factoryLibraries });

  const rewards = rewardsFactory.attach(config.rewardsProxy);
  const poolProxy = await rewards.foundationPool();
  const sesh = await rewards.designatedToken();

  const rewardsImpl = await upgrades.prepareUpgrade(config.rewardsProxy, rewardsFactory, LINKED_LIBRARIES);
  const poolImpl = await upgrades.prepareUpgrade(poolProxy, poolFactory);
  const factoryImpl = await upgrades.prepareUpgrade(config.factoryProxy, factoryFactory, LINKED_LIBRARIES);

  const { newToken, requirement, claimThreshold, cutoff, poolRate, swap } = config;
  const transactions = [
    await upgradeTx(
      `ServiceNodeRewards: upgrade to ${rewardsImpl} and initializeV2(${newToken}, ${requirement}, ${claimThreshold}, ${cutoff})`,
      config.rewardsProxy, rewardsImpl,
      rewardsFactory.interface.encodeFunctionData('initializeV2', [newToken, requirement, claimThreshold, cutoff])),
    await upgradeTx(
      `RewardRatePool: upgrade to ${poolImpl} and initializeV2()`,
      poolProxy, poolImpl, poolFactory.interface.encodeFunctionData('initializeV2')),
    await upgradeTx(
      `ServiceNodeContributionFactory: upgrade to ${factoryImpl}`,
      config.factoryProxy, factoryImpl, '0x'),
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
      to: config.rewardsProxy,
      data: rewardsFactory.interface.encodeFunctionData('setSeshSwap', [swap]),
    },
  ];

  const verifications = [
    ...Object.entries({ ...rewardsLibraries, ...factoryLibraries }).map(([contract, address]) =>
      ({ address, contract, libraries: {}, constructorArguments: [] })),
    { address: rewardsImpl, contract: rewardsName, libraries: rewardsLibraries, constructorArguments: [] },
    { address: poolImpl, contract: poolName, libraries: {}, constructorArguments: [] },
    { address: factoryImpl, contract: FACTORY_NAME, libraries: factoryLibraries, constructorArguments: [] },
  ];

  return {
    owner: await (await ethers.getContractAt(['function owner() view returns (address)'], transactions[0].to)).owner(),
    libraries: { ...rewardsLibraries, ...factoryLibraries },
    implementations: { rewards: rewardsImpl, pool: poolImpl, factory: factoryImpl },
    transactions,
    verifications,
  };
}

/**
 * Verifies each of `verifications` on the explorer, continuing past failures, and returns the
 * ones that failed, each with the error's message.
 */
async function verifyAll(verifications) {
  const failed = [];
  for (const verification of verifications) {
    try {
      await hre.run('verify:verify', { ...verification, force: true });
    } catch (error) {
      failed.push({ ...verification, error: error.message });
    }
  }
  return failed;
}

async function main() {
  const plan = await prepareUpgrades({
    rewardsProxy: ethers.getAddress(env('SN_REWARDS')),
    factoryProxy: ethers.getAddress(env('FACTORY')),
    newToken: ethers.getAddress(env('NEW_TOKEN')),
    requirement: BigInt(env('NEW_TOKEN_STAKING_REQUIREMENT')),
    claimThreshold: BigInt(env('NEW_TOKEN_CLAIM_THRESHOLD')),
    poolRate: BigInt(env('NEW_TOKEN_POOL_RATE')),
    cutoff: BigInt(env('GRANDFATHER_CUTOFF')),
    swap: ethers.getAddress(env('SESH_SWAP')),
    rewardsContract: process.env.REWARDS_CONTRACT,
    poolContract: process.env.POOL_CONTRACT,
  });
  const { verifications, ...printed } = plan;
  console.log(JSON.stringify(printed, null, 2));

  if (process.env.SKIP_VERIFY === '1') {
    console.error('SKIP_VERIFY=1: nothing was verified on the explorer.');
    return;
  }
  const failed = await verifyAll(verifications);
  if (failed.length > 0) {
    console.error(`${failed.length} of ${verifications.length} verifications failed.  To verify these by hand, ` +
                  'compile with this checkout\'s hardhat.config.js settings; none takes constructor arguments:');
    console.error(JSON.stringify(failed, null, 2));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { prepareUpgrades, verifyAll };
