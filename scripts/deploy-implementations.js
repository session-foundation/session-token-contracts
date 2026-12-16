// Prepares the upgrade of the deployed ServiceNodeRewards, RewardRatePool and
// ServiceNodeContributionFactory proxies to this checkout's contracts, for an owner that cannot run
// hardhat (a multisig):
//
//  1. Checks each new implementation's storage layout against the one its proxy runs now (as
//     recorded in this checkout's .openzeppelin manifest for the network), then deploys the
//     implementations and the libraries they link. Any funded account can do this; the proxies are
//     not touched.
//  2. Prints, as JSON, the addresses of the libraries and the implementations, and the transactions
//     that the owners must then execute, in order, each as the account that must send it, the
//     address to call and its calldata: the three upgrades, then listing the new token in the
//     pool, stopping SESH's pool payouts, and setting the SESH swap.
//  3. Verifies the libraries and the implementations on the network's block explorer.  A failed
//     verification does not stop the others; each failure is reported at the end with what is
//     needed to repeat it by hand.
//
// The upgraded rewards contract calls the upgraded pool, and the upgraded factory's contribution
// contracts call the upgraded rewards contract, so the owner should execute the list as one batch.
//
//   npx hardhat run scripts/deploy-implementations.js --network <network>
//
// With DRY_RUN=1 it instead rehearses the whole upgrade on Hardhat's in-process network forked
// from the target network (FORK_URL, FORK_BLOCK and FORK_CHAIN_ID; see hardhat.config.js), and
// sends nothing to any real network:
//
//   DRY_RUN=1 FORK_URL=... FORK_BLOCK=... FORK_CHAIN_ID=... npx hardhat run scripts/deploy-implementations.js
//
// The rehearsal checks the preconditions (each proxy's implementation, its ProxyAdmin's version
// and owner, the contracts' owners, the new contracts' sizes), records the contracts' state through
// the deployed contracts' interface, deploys everything as the real run does, executes the owners'
// transactions while impersonating the owners, and then checks every value that the upgrade must
// keep or set, failing on any difference.  It prints the gas of each deployment and transaction.
//
// Before rehearsing, a dry run copies the contracts' storage at the fork block into the fork in
// bulk (see fork-prefetch.js): the public endpoints keep a block's state for only a short window,
// and a fork that fetches one slot at a time cannot read a contract with over a thousand nodes
// within it.
//
// A dry run refuses to start unless the network is the forked in-process network and none of the
// private keys that hardhat.config.js reads is set.  It deploys from a newly generated key that it
// never prints or stores, and refuses to continue unless that account's balance and transaction
// count on the forked chain are zero, before funding it on the fork only, so that the only account
// a dry run can sign with holds nothing on the real network.  It works on a temporary copy of the
// .openzeppelin manifests, so that it records nothing in the checkout's manifests.
//
// Environment:
//   SN_REWARDS                     the ServiceNodeRewards proxy
//   FACTORY                        the ServiceNodeContributionFactory proxy
//   NEW_TOKEN                      the token new nodes stake
//   NEW_TOKEN_STAKING_REQUIREMENT  its staking requirement, in atomic units
//   NEW_TOKEN_CLAIM_THRESHOLD      the most of it claimable per claim cycle, in atomic units
//   NEW_TOKEN_POOL_RATE            its pool payout rate (see RewardRatePool.Currency)
//   GRANDFATHER_CUTOFF             unix time before which registered nodes may re-stake SESH
//   SESH_SWAP                      the swap that turns a SESH liquidation penalty into the new token;
//                                  in a dry run, "mock" deploys a MockTokenSwap on the fork instead
//   REWARDS_CONTRACT, POOL_CONTRACT  optional contract names to deploy, for networks that run the
//                                  Testnet variants (default ServiceNodeRewards, RewardRatePool)
//   SKIP_VERIFY=1                  do not verify on the explorer, for networks that have none, such
//                                  as a private devnet; the script never verifies on a local network
//                                  (see explorer.js) whatever this says
//   DRY_RUN=1                      rehearse on a fork instead, as described above
//   EXPECTED_REWARDS_IMPLEMENTATION, EXPECTED_POOL_IMPLEMENTATION, EXPECTED_FACTORY_IMPLEMENTATION
//                                  optional, dry run only: the implementations that the proxies
//                                  must run now; without them the current ones are only printed
//   RECIPIENTS                     optional, dry run only: comma-separated reward recipients whose
//                                  records must survive the upgrade

const fs = require('fs');
const os = require('os');
const path = require('path');

// The upgrades plugin reads this when it is first used, so it must be set before any use.
if (process.env.DRY_RUN === '1' && !process.env.MANIFEST_DEFAULT_DIR) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-implementations-dry-run-'));
  const manifests = path.resolve('.openzeppelin');
  if (fs.existsSync(manifests))
    for (const file of fs.readdirSync(manifests))
      if (file.endsWith('.json')) fs.copyFileSync(path.join(manifests, file), path.join(copy, file));
  process.env.MANIFEST_DEFAULT_DIR = copy;
}

const hre = require('hardhat');
const { ethers, upgrades, network } = hre;
const { deployLinkedLibraries, LINKED_LIBRARIES } = require('./linking');
const prefetch = require('./fork-prefetch');
const { refuseLocalNetwork } = require('./explorer');

const REWARDS_NAME = 'contracts/ServiceNodeRewards.sol:ServiceNodeRewards';
const POOL_NAME = 'contracts/RewardRatePool.sol:RewardRatePool';
const FACTORY_NAME = 'contracts/ServiceNodeContributionFactory.sol:ServiceNodeContributionFactory';
const MAX_CODE_SIZE = 24576;
const PROXY_ADMIN_INTERFACE_VERSION = '5.0.0';
const PRIVATE_KEY_VARIABLES = ['ARB_PRIVATE_KEY', 'ARB_SEPOLIA_PRIVATE_KEY', 'ETH_PRIVATE_KEY', 'DEVNET_PRIVATE_KEY'];
const GRANDFATHER_WINDOW = 21n * 24n * 60n * 60n;
const YEAR = 365n * 24n * 60n * 60n;
const ZERO_KEY = [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash];
const IMPLEMENTATION_SLOT = BigInt('0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc');
const ADMIN_SLOT = BigInt('0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103');
const NAMESPACES = ['openzeppelin.storage.Initializable', 'openzeppelin.storage.Ownable',
                    'openzeppelin.storage.Ownable2Step', 'openzeppelin.storage.Pausable'];
const PREFETCH_SAMPLE = 500;

function env(name) {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} must be set`);
  return value;
}

const PROXY_ADMIN = new ethers.Interface([
  'function owner() view returns (address)',
  'function UPGRADE_INTERFACE_VERSION() view returns (string)',
  'function upgradeAndCall(address proxy, address implementation, bytes data) payable',
]);

async function ownerOf(address) {
  return new ethers.Contract(address, ['function owner() view returns (address)'], ethers.provider).owner();
}

async function upgradeTx(description, proxy, implementation, data) {
  const admin = await upgrades.erc1967.getAdminAddress(proxy);
  return {
    description,
    from: await ownerOf(admin),
    to: admin,
    data: PROXY_ADMIN.encodeFunctionData('upgradeAndCall', [proxy, implementation, data]),
  };
}

/** Returns the fully qualified name of the contract that `name` refers to. */
async function fullName(name) {
  const { sourceName, contractName } = await hre.artifacts.readArtifact(name);
  return `${sourceName}:${contractName}`;
}

/** Returns the fully qualified names of the libraries that contract `name` links. */
async function linkedLibraryNames(name) {
  const { linkReferences } = await hre.artifacts.readArtifact(name);
  return Object.entries(linkReferences).flatMap(([source, libraries]) =>
    Object.keys(libraries).map((library) => `${source}:${library}`));
}

/** Converts ethers results and bigints to plain arrays, objects and strings, so that they compare and print. */
function plain(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return [...value].map(plain);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, plain(v)]));
  return value;
}

/**
 * Deploys the libraries and the implementations for the upgrade described by `config` (the
 * environment settings above, parsed: rewardsProxy, factoryProxy, newToken, requirement,
 * claimThreshold, poolRate, cutoff, swap, optionally rewardsContract and poolContract, and
 * optionally the `deployer` signer, by default the network's first account), and returns the plan:
 *
 * - `owner`: the owner of the rewards proxy's ProxyAdmin;
 * - `libraries`: the address of each deployed library, by fully qualified name;
 * - `implementations`: the address of each implementation;
 * - `deployments`: the hash of each deployment transaction, by fully qualified name;
 * - `transactions`: the owners' transactions, in order, each with the account that must send it;
 * - `verifications`: what explorer verification needs for each library and implementation: its
 *   address, its fully qualified name, the libraries it links and its constructor arguments.
 */
async function prepareUpgrades(config) {
  for (const [name, address] of [['NEW_TOKEN', config.newToken], ['SESH_SWAP', config.swap]])
    if ((await ethers.provider.getCode(address)) === '0x')
      throw new Error(`${name} ${address} is not a contract on this network`);

  const deployer = config.deployer ?? (await ethers.getSigners())[0];
  const rewardsName = await fullName(config.rewardsContract || REWARDS_NAME);
  const poolName = await fullName(config.poolContract || POOL_NAME);

  const deployments = {};
  const rewardsLibraries = await deployLinkedLibraries(rewardsName, deployer, deployments);
  const factoryLibraries = await deployLinkedLibraries(FACTORY_NAME, deployer, deployments);
  const rewardsFactory = await ethers.getContractFactory(rewardsName, { signer: deployer, libraries: rewardsLibraries });
  const poolFactory = await ethers.getContractFactory(poolName, deployer);
  const factoryFactory = await ethers.getContractFactory(FACTORY_NAME, { signer: deployer, libraries: factoryLibraries });

  const rewards = rewardsFactory.attach(config.rewardsProxy);
  const poolProxy = await rewards.foundationPool();
  const sesh = await rewards.designatedToken();

  // Returns the new implementation's address, recording its deployment transaction; the plugin
  // returns an address instead of a transaction when the implementation is already deployed.
  async function prepare(name, proxy, contractFactory, options) {
    const result = await upgrades.prepareUpgrade(proxy, contractFactory, { ...options, getTxResponse: true });
    if (typeof result === 'string') return result;
    deployments[name] = result.hash;
    return (await result.wait()).contractAddress;
  }
  const rewardsImpl = await prepare(rewardsName, config.rewardsProxy, rewardsFactory, LINKED_LIBRARIES);
  const poolImpl = await prepare(poolName, poolProxy, poolFactory, {});
  const factoryImpl = await prepare(FACTORY_NAME, config.factoryProxy, factoryFactory, LINKED_LIBRARIES);

  const { newToken, requirement, claimThreshold, cutoff, poolRate, swap } = config;
  const poolOwner = await ownerOf(poolProxy);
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
      from: poolOwner,
      to: poolProxy,
      data: poolFactory.interface.encodeFunctionData('addCurrency', [newToken, poolRate]),
    },
    {
      description: `RewardRatePool.setPayoutRate(${sesh}, 0)`,
      from: poolOwner,
      to: poolProxy,
      data: poolFactory.interface.encodeFunctionData('setPayoutRate', [sesh, 0]),
    },
    {
      description: `ServiceNodeRewards.setSeshSwap(${swap})`,
      from: await ownerOf(config.rewardsProxy),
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
    owner: transactions[0].from,
    libraries: { ...rewardsLibraries, ...factoryLibraries },
    implementations: { rewards: rewardsImpl, pool: poolImpl, factory: factoryImpl },
    deployments,
    transactions,
    verifications,
  };
}

/**
 * Verifies each of `verifications` on the explorer, continuing past failures, and returns the
 * ones that failed, each with the error's message.  Throws, before any verification, on a local
 * network.  `verify`, which takes the arguments of hardhat-verify's verify:verify task, replaces
 * the explorer call, for tests; it is not subject to the local network check.
 */
async function verifyAll(verifications, verify) {
  if (!verify) {
    await refuseLocalNetwork(hre);
    verify = (args) => hre.run('verify:verify', args);
  }
  const failed = [];
  for (const verification of verifications) {
    try {
      await verify({ ...verification, force: true });
    } catch (error) {
      failed.push({ ...verification, error: error.message });
    }
  }
  return failed;
}

//////////////////////////////////////////////////////////////////////////////////////////////////
// The dry run

// The deployed (pre-upgrade) contracts' functions that the rehearsal reads before the upgrade.
// Some of them, such as the claim threshold, no longer exist after it.
const OLD_REWARDS_ABI = [
  'function VERSION() view returns (uint256)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function paused() view returns (bool)',
  'function isStarted() view returns (bool)',
  'function designatedToken() view returns (address)',
  'function foundationPool() view returns (address)',
  'function nextServiceNodeID() view returns (uint64)',
  'function totalNodes() view returns (uint256)',
  'function blsNonSignerThreshold() view returns (uint256)',
  'function blsNonSignerThresholdMax() view returns (uint256)',
  'function signatureExpiry() view returns (uint256)',
  'function proofOfPossessionTag() view returns (bytes32)',
  'function rewardTag() view returns (bytes32)',
  'function exitTag() view returns (bytes32)',
  'function liquidateTag() view returns (bytes32)',
  'function hashToG2Tag() view returns (bytes32)',
  'function stakingRequirement() view returns (uint256)',
  'function maxContributors() view returns (uint256)',
  'function liquidatorRewardRatio() view returns (uint256)',
  'function poolShareOfLiquidationRatio() view returns (uint256)',
  'function recipientRatio() view returns (uint256)',
  'function claimThreshold() view returns (uint256)',
  'function claimCycle() view returns (uint256)',
  'function currentClaimTotal() view returns (uint256)',
  'function currentClaimCycle() view returns (uint256)',
  'function lastHeightPubkeyWasAggregated() view returns (uint256)',
  'function numPubkeyAggregationsForHeight() view returns (uint256)',
  'function aggregatePubkey() view returns ((uint256 X, uint256 Y))',
  'function allServiceNodeIDs() view returns (uint64[] ids, (uint256 X, uint256 Y)[] pubkeys)',
  'function serviceNodes(uint64) view returns ((uint64 next, uint64 prev, address operator, (uint256 X, uint256 Y) blsPubkey, uint256 addedTimestamp, uint256 leaveRequestTimestamp, uint256 latestLeaveRequestTimestamp, uint256 deposit, ((address addr, address beneficiary) staker, uint256 stakedAmount)[] contributors, uint256 ed25519Pubkey))',
  'function serviceNodeIDs(bytes) view returns (uint64)',
  'function ed25519ToServiceNodeID(uint256) view returns (uint64)',
  'function recipients(address) view returns (uint256 rewards, uint256 claimed)',
];
const OLD_POOL_ABI = [
  'function VERSION() view returns (uint256)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function SESH() view returns (address)',
  'function beneficiary() view returns (address)',
  'function totalPaidOut() view returns (uint256)',
  'function lastPaidOutTime() view returns (uint256)',
];
const OLD_FACTORY_ABI = [
  'function VERSION() view returns (uint256)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function paused() view returns (bool)',
  'function stakingRewardsContract() view returns (address)',
];
const ERC20 = ['function balanceOf(address) view returns (uint256)'];

// Settings that the upgrade must not change, read by the same name before and after it.
const KEPT_REWARDS_SETTINGS = [
  'owner', 'pendingOwner', 'paused', 'isStarted', 'designatedToken', 'foundationPool', 'nextServiceNodeID',
  'totalNodes', 'blsNonSignerThreshold', 'blsNonSignerThresholdMax', 'signatureExpiry', 'proofOfPossessionTag',
  'rewardTag', 'exitTag', 'liquidateTag', 'hashToG2Tag', 'stakingRequirement', 'maxContributors',
  'liquidatorRewardRatio', 'poolShareOfLiquidationRatio', 'recipientRatio', 'claimCycle',
  'lastHeightPubkeyWasAggregated', 'numPubkeyAggregationsForHeight',
];
const KEPT_POOL_SETTINGS = ['owner', 'pendingOwner', 'SESH', 'beneficiary'];
const KEPT_FACTORY_SETTINGS = ['owner', 'pendingOwner', 'paused', 'stakingRewardsContract'];

/** Returns the storage slot of an ERC-7201 namespace. */
function namespaceSlot(id) {
  const hash = BigInt(ethers.keccak256(ethers.toUtf8Bytes(id))) - 1n;
  return BigInt(ethers.keccak256(ethers.toBeHex(hash, 32))) & ~0xffn;
}

/** Returns the version that a contract's initialisers have reached. */
async function initializedVersion(address) {
  const slot = await ethers.provider.getStorage(address, namespaceSlot('openzeppelin.storage.Initializable'));
  return BigInt(slot) & 0xffffffffffffffffn;
}

/** Returns the bytes under which `serviceNodeIDs` maps a node's BN254 key. */
function bn254KeyBytes([X, Y]) {
  return ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [X, Y]);
}

async function balanceOf(token, account) {
  return new ethers.Contract(token, ERC20, ethers.provider).balanceOf(account);
}

/**
 * Returns the state that the upgrade must preserve, read through the deployed contracts' ABI:
 * the rewards contract's settings and claim state, its aggregate key, every node's full record
 * with its Ed25519 and BN254 key mappings, the records of `recipients`, the token balances of the
 * rewards contract and the pool, the pool's settings and payout state, and the factory's settings.
 */
async function snapshot({ rewardsProxy, poolProxy, factoryProxy, newToken }, recipients) {
  const rewards = new ethers.Contract(rewardsProxy, OLD_REWARDS_ABI, ethers.provider);
  const pool = new ethers.Contract(poolProxy, OLD_POOL_ABI, ethers.provider);
  const factory = new ethers.Contract(factoryProxy, OLD_FACTORY_ABI, ethers.provider);
  const state = { rewards: {}, pool: {}, factory: {}, nodes: {}, recipients: {} };
  for (const name of [...KEPT_REWARDS_SETTINGS, 'VERSION', 'claimThreshold', 'currentClaimTotal', 'currentClaimCycle'])
    state.rewards[name] = plain(await rewards[name]());
  state.rewards.aggregatePubkey = plain(await rewards.aggregatePubkey());
  const [ids, pubkeys] = await rewards.allServiceNodeIDs();
  state.rewards.allServiceNodeIDs = plain([ids, pubkeys]);
  for (const id of ids) {
    const record = plain(await rewards.serviceNodes(id));
    state.nodes[id] = {
      record,
      ed25519ToServiceNodeID: plain(await rewards.ed25519ToServiceNodeID(record[9])),
      serviceNodeIDs: plain(await rewards.serviceNodeIDs(bn254KeyBytes(record[3]))),
    };
  }
  for (const recipient of recipients) state.recipients[recipient] = plain(await rewards.recipients(recipient));
  for (const name of [...KEPT_POOL_SETTINGS, 'VERSION', 'totalPaidOut', 'lastPaidOutTime'])
    state.pool[name] = plain(await pool[name]());
  for (const name of [...KEPT_FACTORY_SETTINGS, 'VERSION']) state.factory[name] = plain(await factory[name]());
  const sesh = state.rewards.designatedToken;
  state.balances = {
    rewardsSesh: plain(await balanceOf(sesh, rewardsProxy)),
    rewardsNewToken: plain(await balanceOf(newToken, rewardsProxy)),
    poolSesh: plain(await balanceOf(sesh, poolProxy)),
    poolNewToken: plain(await balanceOf(newToken, poolProxy)),
  };
  return state;
}

/**
 * Throws unless every manifest that the upgrades plugin would write, move or lock on this network
 * is outside .openzeppelin, and returns the manifest that it uses and the one it reads from.
 */
async function checkManifestIsolation() {
  const plugin = path.dirname(require.resolve('@openzeppelin/hardhat-upgrades/package.json'));
  const { Manifest } = require(require.resolve('@openzeppelin/upgrades-core', { paths: [plugin] }));
  const manifest = await Manifest.forNetwork(network.provider);
  const tracked = path.resolve('.openzeppelin') + path.sep;
  const inside = (file) => path.resolve(file).startsWith(tracked);
  const problems = [];
  if (inside(manifest.file)) problems.push(`it would write ${manifest.file}`);
  if (manifest.fallbackFile !== manifest.file && inside(manifest.fallbackFile) && fs.existsSync(manifest.fallbackFile))
    problems.push(`it would move ${manifest.fallbackFile}`);
  if (manifest.parent && inside(path.join(manifest.parent.dir, 'manifest')))
    problems.push(`it would lock and read ${manifest.parent.dir}`);
  if (problems.length > 0)
    throw new Error(`the upgrades plugin's manifest is not isolated from .openzeppelin: ${problems.join('; ')}`);
  return { file: manifest.file, reads: manifest.parent?.dir };
}

/**
 * Copies into the in-process fork, through `provider`, the storage of the rewards contract, the
 * pool and the factory that the rehearsal reads: every state variable stored in place, every
 * node's record with its contributors and key mappings, the records of `recipients`, the slots
 * that the checks read after the upgrade, and each proxy's ERC-1967 and OpenZeppelin slots.  The
 * values are read with `remote` (see fork-prefetch.js) at `block`, by eth_call with a state override
 * if the remote network supports it and by eth_getStorageAt otherwise, and a random sample of them
 * is then compared with fresh eth_getStorageAt reads.  Returns the slots copied, their number for
 * each contract, the read method and the time taken.
 */
async function prefetchForkState(config, recipients, { remote, block, provider, log = console.log }) {
  const started = Date.now();
  const at = ethers.toQuantity(block);
  const rewardsAbi = new ethers.Interface(OLD_REWARDS_ABI);
  const [poolResult, seshResult, idsResult] = await remote(['foundationPool', 'designatedToken', 'allServiceNodeIDs'].map((fn) =>
    ({ method: 'eth_call', params: [{ to: config.rewardsProxy, data: rewardsAbi.encodeFunctionData(fn) }, at] })));
  const poolProxy = rewardsAbi.decodeFunctionResult('foundationPool', poolResult)[0];
  const sesh = rewardsAbi.decodeFunctionResult('designatedToken', seshResult)[0];
  const [ids, pubkeys] = rewardsAbi.decodeFunctionResult('allServiceNodeIDs', idsResult);

  const rewardsLayout = await prefetch.storageLayout(hre, await fullName(config.rewardsContract || REWARDS_NAME));
  const poolLayout = await prefetch.storageLayout(hre, await fullName(config.poolContract || POOL_NAME));
  const factoryLayout = await prefetch.storageLayout(hre, FACTORY_NAME);

  const wanted = new Map();
  const arrays = [];
  const add = (address, { slots, arrays: found = [] }, layout) => {
    for (const slot of slots) wanted.set(`${address}:${slot}`, { address, slot });
    for (const array of found) arrays.push({ address, layout, ...array });
  };
  const entryOf = (layout, label, key) => {
    const { slot, type } = prefetch.variable(layout, label);
    const base = prefetch.mappingSlot(key, slot);
    return prefetch.valueSlots(layout, layout.types[type].value, base);
  };
  const proxySlots = [IMPLEMENTATION_SLOT, ADMIN_SLOT, ...NAMESPACES.flatMap((id) => [namespaceSlot(id), namespaceSlot(id) + 1n])];
  for (const [address, layout] of [[config.rewardsProxy, rewardsLayout], [poolProxy, poolLayout], [config.factoryProxy, factoryLayout]]) {
    add(address, { slots: proxySlots });
    add(address, prefetch.stateSlots(layout), layout);
  }
  const nodes = prefetch.variable(rewardsLayout, '_serviceNodes');
  const nodeType = rewardsLayout.types[nodes.type].value;
  const edMember = rewardsLayout.types[nodeType].members.find((m) => m.label === 'ed25519Pubkey');
  const edSlots = [];
  for (const id of [0n, ...ids]) {
    const base = prefetch.mappingSlot(prefetch.wordKey(id), nodes.slot);
    add(config.rewardsProxy, prefetch.valueSlots(rewardsLayout, nodeType, base), rewardsLayout);
    edSlots.push(base + BigInt(edMember.slot));
    add(config.rewardsProxy, entryOf(rewardsLayout, '_bls381Pubkeys', prefetch.wordKey(id)));
    add(config.rewardsProxy, entryOf(rewardsLayout, 'stakedInNewToken', prefetch.wordKey(id)));
  }
  for (const pubkey of pubkeys)
    add(config.rewardsProxy, entryOf(rewardsLayout, 'serviceNodeIDs', bn254KeyBytes(pubkey)));
  for (const recipient of recipients)
    add(config.rewardsProxy, entryOf(rewardsLayout, 'recipients', prefetch.wordKey(recipient)));
  for (const token of [sesh, config.newToken]) {
    add(config.rewardsProxy, entryOf(rewardsLayout, 'claimLimits', prefetch.wordKey(token)));
    add(config.rewardsProxy, entryOf(rewardsLayout, 'totalStaked', prefetch.wordKey(token)));
    add(poolProxy, entryOf(poolLayout, 'currencyInfo', prefetch.wordKey(token)));
  }

  const method = await prefetch.supportsOverride(remote, block, config.rewardsProxy, proxySlots)
    ? 'eth_call with a state override' : 'eth_getStorageAt';
  const read = method === 'eth_getStorageAt' ? prefetch.readSlots : prefetch.readSlotsByOverride;

  // The first pass gives the arrays' lengths and the nodes' Ed25519 keys, which locate the rest.
  const entries = await read(remote, block, [...wanted.values()]);
  const value = new Map(entries.map((e) => [`${e.address}:${e.slot}`, e.value]));
  const more = new Map();
  for (const slot of edSlots) {
    const ed = value.get(`${config.rewardsProxy}:${slot}`);
    for (const s of entryOf(rewardsLayout, 'ed25519ToServiceNodeID', ed).slots)
      more.set(`${config.rewardsProxy}:${s}`, { address: config.rewardsProxy, slot: s });
  }
  while (arrays.length > 0) {
    const { address, layout, lengthSlot, typeId } = arrays.pop();
    const length = Number(BigInt(value.get(`${address}:${lengthSlot}`) ?? '0x0'));
    const elements = prefetch.arrayElementSlots(layout, typeId, lengthSlot, length);
    for (const s of elements.slots) if (!value.has(`${address}:${s}`)) more.set(`${address}:${s}`, { address, slot: s });
    if (elements.arrays.length > 0) throw new Error('nested dynamic arrays are not supported');
  }
  const extra = await read(remote, block, [...more.values()]);
  const all = [...entries, ...extra];
  const readTime = Date.now();
  await prefetch.writeSlots(provider, all);
  const written = Date.now();
  const checked = await prefetch.verifySample(provider, remote, block, all, PREFETCH_SAMPLE);
  const verified = Date.now();

  const counts = {};
  for (const [name, address] of [['rewards', config.rewardsProxy], ['pool', poolProxy], ['factory', config.factoryProxy]])
    counts[name] = all.filter((e) => e.address === address).length;
  const seconds = { read: (readTime - started) / 1000, write: (written - readTime) / 1000, verify: (verified - written) / 1000 };
  log(`prefetched ${all.length} slots at block ${block} (${JSON.stringify(counts)}) for ${ids.length} nodes by ${method}: ` +
      `read in ${seconds.read} s, written in ${seconds.write} s; ${checked} randomly chosen slots match a fresh ` +
      `eth_getStorageAt read of the chain (${seconds.verify} s)` + (remote.stats ? `; requests ${JSON.stringify(remote.stats)}` : ''));
  return { counts, slots: all, checked, method, seconds };
}

/**
 * Rehearses the whole upgrade described by `config` (as for `prepareUpgrades`, without
 * `deployer`) on the in-process network, which in a real dry run is a fork of the target network,
 * and returns a report of the preconditions, the gas used and the checks made.  Throws, listing
 * every difference, if a precondition or a check fails.
 *
 * Options: `recipients` whose reward records must survive; `expected`, the implementations
 * `{ rewards, pool, factory }` that the proxies must run now; `deployer`, the account to deploy
 * from, by default a newly generated key, which must have no balance and no transactions;
 * `afterExecute`, called after the owners' transactions and before the checks (for tests); and
 * `log` for progress.
 */
async function rehearseUpgrade(config, { recipients = [], expected = {}, deployer, afterExecute, log = console.log } = {}) {
  if (network.name !== 'hardhat') throw new Error('the rehearsal runs only on the in-process hardhat network');
  const manifest = await checkManifestIsolation();
  log(`upgrades plugin manifest: ${manifest.file}${manifest.reads ? `, reading ${manifest.reads}` : ''}`);

  deployer ??= ethers.Wallet.createRandom().connect(ethers.provider);
  const deployerAddress = await deployer.getAddress();
  const deployerBalance = await ethers.provider.getBalance(deployerAddress);
  const deployerNonce = await ethers.provider.getTransactionCount(deployerAddress);
  if (deployerBalance !== 0n || deployerNonce !== 0)
    throw new Error(`the deployer ${deployerAddress} has balance ${deployerBalance} and ${deployerNonce} transactions; ` +
                    'a dry run deploys only from an account that has neither');
  await network.provider.send('hardhat_setBalance', [deployerAddress, ethers.toQuantity(ethers.parseEther('100'))]);
  log(`deployer ${deployerAddress}: a new key, with no balance and no transactions on the forked chain`);

  const rewardsName = await fullName(config.rewardsContract || REWARDS_NAME);
  const poolName = await fullName(config.poolContract || POOL_NAME);
  const oldRewards = new ethers.Contract(config.rewardsProxy, OLD_REWARDS_ABI, ethers.provider);
  const sesh = await oldRewards.designatedToken();
  if (config.swap === 'mock') {
    const swap = await (await ethers.getContractFactory('MockTokenSwap', deployer)).deploy(sesh, config.newToken, 1, 1);
    config = { ...config, swap: await swap.getAddress() };
    log(`SESH_SWAP: using a MockTokenSwap deployed on the fork at ${config.swap}, in place of a real swap`);
  }

  // Preconditions
  const failures = [];
  const poolProxy = await oldRewards.foundationPool();
  const proxies = { rewards: config.rewardsProxy, pool: poolProxy, factory: config.factoryProxy };
  const factoryRewards = await new ethers.Contract(config.factoryProxy, OLD_FACTORY_ABI, ethers.provider).stakingRewardsContract();
  if (factoryRewards !== config.rewardsProxy)
    failures.push(`the factory's stakingRewardsContract is ${factoryRewards}, not the rewards proxy ${config.rewardsProxy}`);
  const preconditions = {};
  for (const [name, proxy] of Object.entries(proxies)) {
    const implementation = await upgrades.erc1967.getImplementationAddress(proxy);
    const adminAddress = await upgrades.erc1967.getAdminAddress(proxy);
    const admin = new ethers.Contract(adminAddress, PROXY_ADMIN, ethers.provider);
    const version = await admin.UPGRADE_INTERFACE_VERSION();
    preconditions[name] = {
      proxy, implementation, proxyAdmin: adminAddress, proxyAdminOwner: await admin.owner(),
      proxyAdminVersion: version, owner: await ownerOf(proxy),
    };
    if (expected[name] && implementation !== ethers.getAddress(expected[name]))
      failures.push(`the ${name} proxy's implementation is ${implementation}, not the expected ${expected[name]}`);
    if (version !== PROXY_ADMIN_INTERFACE_VERSION)
      failures.push(`the ${name} ProxyAdmin's UPGRADE_INTERFACE_VERSION is ${version}, not ${PROXY_ADMIN_INTERFACE_VERSION}`);
  }
  const sizes = {};
  for (const name of [rewardsName, poolName, FACTORY_NAME,
                      ...(await linkedLibraryNames(rewardsName)), ...(await linkedLibraryNames(FACTORY_NAME))]) {
    sizes[name] = ((await hre.artifacts.readArtifact(name)).deployedBytecode.length - 2) / 2;
    if (sizes[name] > MAX_CODE_SIZE) failures.push(`${name} is ${sizes[name]} bytes, over the ${MAX_CODE_SIZE}-byte limit`);
  }
  log(`preconditions: ${JSON.stringify({ proxies: preconditions, sizes }, null, 2)}`);
  if (failures.length > 0) throw new Error(`precondition failed:\n  ${failures.join('\n  ')}`);

  const before = await snapshot({ rewardsProxy: config.rewardsProxy, poolProxy, factoryProxy: config.factoryProxy,
                                  newToken: config.newToken }, recipients);
  log(`before: ${Object.keys(before.nodes).length} nodes, rewards contract SESH balance ${before.balances.rewardsSesh}`);

  // The deployments and the owners' transactions, as the real run makes them
  const plan = await prepareUpgrades({ ...config, deployer });
  const gas = { deployments: {}, transactions: [] };
  for (const [name, hash] of Object.entries(plan.deployments))
    gas.deployments[name] = (await ethers.provider.getTransactionReceipt(hash)).gasUsed;
  const blocks = [];
  for (const transaction of plan.transactions) {
    await network.provider.send('hardhat_impersonateAccount', [transaction.from]);
    if ((await ethers.provider.getBalance(transaction.from)) < ethers.parseEther('1'))
      await network.provider.send('hardhat_setBalance', [transaction.from, ethers.toQuantity(ethers.parseEther('1'))]);
    const sender = await ethers.getSigner(transaction.from);
    const receipt = await (await sender.sendTransaction({ to: transaction.to, data: transaction.data })).wait();
    await network.provider.send('hardhat_stopImpersonatingAccount', [transaction.from]);
    gas.transactions.push({ description: transaction.description, from: transaction.from, gasUsed: receipt.gasUsed });
    blocks.push(await ethers.provider.getBlock(receipt.blockNumber));
  }
  if (afterExecute) await afterExecute();

  // The checks
  const checks = [];
  const differences = [];
  function check(name, actual, wanted) {
    const ok = JSON.stringify(plain(actual)) === JSON.stringify(plain(wanted));
    checks.push({ name, ok });
    if (!ok) differences.push(`${name}: ${JSON.stringify(plain(actual))}, expected ${JSON.stringify(plain(wanted))}`);
  }
  const rewards = await ethers.getContractAt(rewardsName, config.rewardsProxy);
  const pool = await ethers.getContractAt(poolName, poolProxy);
  const factory = await ethers.getContractAt(FACTORY_NAME, config.factoryProxy);

  for (const [name, proxy] of Object.entries(proxies))
    check(`${name} implementation`, await upgrades.erc1967.getImplementationAddress(proxy), plan.implementations[name]);

  for (const name of KEPT_REWARDS_SETTINGS) check(`rewards ${name}`, await rewards[name](), before.rewards[name]);
  check('rewards aggregatePubkey', await rewards.aggregatePubkey(), before.rewards.aggregatePubkey);
  check('rewards allServiceNodeIDs', await rewards.allServiceNodeIDs(), before.rewards.allServiceNodeIDs);
  let staked = 0n;
  let nodesDiffering = 0;
  for (const [id, node] of Object.entries(before.nodes)) {
    const differencesBefore = differences.length;
    check(`node ${id} record`, await rewards.serviceNodes(id), node.record);
    check(`node ${id} ed25519ToServiceNodeID`, await rewards.ed25519ToServiceNodeID(node.record[9]), node.ed25519ToServiceNodeID);
    check(`node ${id} serviceNodeIDs`, await rewards.serviceNodeIDs(bn254KeyBytes(node.record[3])), node.serviceNodeIDs);
    check(`node ${id} BLS12-381 key`, await rewards.bls381Pubkey(id), ZERO_KEY);
    check(`node ${id} stakedInNewToken`, await rewards.stakedInNewToken(id), false);
    if (differences.length > differencesBefore) nodesDiffering += 1;
    staked += BigInt(node.record[7]);
  }
  for (const [recipient, record] of Object.entries(before.recipients)) {
    check(`recipient ${recipient} record`, await rewards.recipients(recipient), record);
    check(`recipient ${recipient} SESH recipientBalances`, await rewards.recipientBalances(recipient, sesh), record);
  }

  check('rewards VERSION', await rewards.VERSION(), 2n);
  check('rewards initialised version', await initializedVersion(config.rewardsProxy), 2n);
  check('rewards newToken', await rewards.newToken(), config.newToken);
  check('rewards newTokenStakingRequirement', await rewards.newTokenStakingRequirement(), config.requirement);
  check('rewards claimLimits(newToken)', await rewards.claimLimits(config.newToken), [config.claimThreshold, 0n, 0n]);
  check('rewards claimLimits(SESH)', await rewards.claimLimits(sesh), BigInt(before.rewards.claimThreshold) === 0n
    ? [0n, 0n, 0n]
    : [before.rewards.claimThreshold, before.rewards.currentClaimCycle, before.rewards.currentClaimTotal]);
  check('rewards totalStaked(SESH), the sum of the nodes\' deposits', await rewards.totalStaked(sesh), staked);
  check('rewards totalStaked(newToken)', await rewards.totalStaked(config.newToken), 0n);
  check('rewards grandfatherCutoff', await rewards.grandfatherCutoff(), config.cutoff);
  check('rewards grandfatherWindow', await rewards.grandfatherWindow(), GRANDFATHER_WINDOW);
  check('rewards lastPoolReleaseTrigger', await rewards.lastPoolReleaseTrigger(), 0n);
  check('rewards seshSwap', await rewards.seshSwap(), config.swap);
  check('rewards bls381Active', await rewards.bls381Active(), false);
  check('rewards bls381KeyCount', await rewards.bls381KeyCount(), 0n);
  check('rewards bls381AggregatePubkey', await rewards.bls381AggregatePubkey(), ZERO_KEY);

  // addCurrency (the fourth transaction) and setPayoutRate (the fifth) each pay out what the pool
  // owes up to their block, as the pool's own code computes it, to the rewards contract.
  const [addTime, rateTime] = [BigInt(blocks[3].timestamp), BigInt(blocks[4].timestamp)];
  const payout = (balance, elapsed, rate) => {
    const amount = (balance * rate * elapsed) / (1000n * YEAR);
    return amount < balance ? amount : balance;
  };
  const poolSesh = BigInt(before.balances.poolSesh);
  const seshRelease1 = payout(poolSesh, addTime - BigInt(before.pool.lastPaidOutTime), 151n);
  const seshRelease2 = payout(poolSesh - seshRelease1, rateTime - addTime, 151n);
  const seshReleased = seshRelease1 + seshRelease2;
  const tokenReleased = payout(BigInt(before.balances.poolNewToken), rateTime - addTime, config.poolRate);
  for (const name of KEPT_POOL_SETTINGS) check(`pool ${name}`, await pool[name](), before.pool[name]);
  check('pool VERSION', await pool.VERSION(), 2n);
  check('pool initialised version', await initializedVersion(poolProxy), 2n);
  check('pool currencies', await pool.currencies(), [sesh, config.newToken]);
  check('pool currencyInfo(SESH)', await pool.currencyInfo(sesh), [0n, BigInt(before.pool.totalPaidOut) + seshReleased, rateTime]);
  check('pool currencyInfo(newToken)', await pool.currencyInfo(config.newToken), [config.poolRate, tokenReleased, rateTime]);
  check('pool SESH balance', await balanceOf(sesh, poolProxy), poolSesh - seshReleased);
  check('pool new token balance', await balanceOf(config.newToken, poolProxy), BigInt(before.balances.poolNewToken) - tokenReleased);
  check('rewards SESH balance', await balanceOf(sesh, config.rewardsProxy), BigInt(before.balances.rewardsSesh) + seshReleased);
  check('rewards new token balance', await balanceOf(config.newToken, config.rewardsProxy),
        BigInt(before.balances.rewardsNewToken) + tokenReleased);

  for (const name of KEPT_FACTORY_SETTINGS) check(`factory ${name}`, await factory[name](), before.factory[name]);
  check('factory VERSION', await factory.VERSION(), 2n);

  const { verifications, ...printedPlan } = plan;
  const report = {
    deployer: deployerAddress,
    preconditions,
    sizes,
    plan: printedPlan,
    gas,
    nodes: Object.keys(before.nodes).length,
    nodesDiffering,
    balances: {
      before: before.balances,
      released: { sesh: seshReleased, newToken: tokenReleased },
      after: {
        rewardsSesh: await balanceOf(sesh, config.rewardsProxy),
        rewardsNewToken: await balanceOf(config.newToken, config.rewardsProxy),
        poolSesh: await balanceOf(sesh, poolProxy),
        poolNewToken: await balanceOf(config.newToken, poolProxy),
      },
    },
    checks,
  };
  if (differences.length > 0)
    throw Object.assign(new Error(`the upgrade changed what it must keep, or set wrongly what it must set:\n  ${differences.join('\n  ')}`),
                        { report });
  return report;
}

async function readConfig() {
  return {
    rewardsProxy: ethers.getAddress(env('SN_REWARDS')),
    factoryProxy: ethers.getAddress(env('FACTORY')),
    newToken: ethers.getAddress(env('NEW_TOKEN')),
    requirement: BigInt(env('NEW_TOKEN_STAKING_REQUIREMENT')),
    claimThreshold: BigInt(env('NEW_TOKEN_CLAIM_THRESHOLD')),
    poolRate: BigInt(env('NEW_TOKEN_POOL_RATE')),
    cutoff: BigInt(env('GRANDFATHER_CUTOFF')),
    swap: process.env.DRY_RUN === '1' && process.env.SESH_SWAP === 'mock' ? 'mock' : ethers.getAddress(env('SESH_SWAP')),
    rewardsContract: process.env.REWARDS_CONTRACT,
    poolContract: process.env.POOL_CONTRACT,
  };
}

async function dryRun() {
  if (network.name !== 'hardhat' || !network.config.forking?.url)
    throw new Error('DRY_RUN=1 runs only on the in-process network forked with FORK_URL');
  const keys = PRIVATE_KEY_VARIABLES.filter((name) => process.env[name]);
  if (keys.length > 0) throw new Error(`DRY_RUN=1 refuses to run while ${keys.join(', ')} ${keys.length > 1 ? 'are' : 'is'} set`);
  const config = await readConfig();
  const expected = {
    rewards: process.env.EXPECTED_REWARDS_IMPLEMENTATION,
    pool: process.env.EXPECTED_POOL_IMPLEMENTATION,
    factory: process.env.EXPECTED_FACTORY_IMPLEMENTATION,
  };
  const recipients = (process.env.RECIPIENTS || '').split(',').filter(Boolean).map((a) => ethers.getAddress(a));
  console.log(`dry run on a fork of chain ${(await ethers.provider.getNetwork()).chainId} at block ${network.config.forking.blockNumber}`);
  await prefetchForkState(config, recipients, {
    remote: prefetch.remoteBatch(network.config.forking.url, { log: console.log }),
    block: network.config.forking.blockNumber,
    provider: network.provider,
  });
  let report;
  try {
    report = await rehearseUpgrade(config, { recipients, expected });
  } catch (error) {
    if (error.report) console.log(JSON.stringify(plain(error.report), null, 2));
    throw error;
  }
  console.log(JSON.stringify(plain(report), null, 2));
  console.log(`dry run passed: ${report.checks.length} checks, ${report.nodes} nodes`);
}

async function main() {
  if (process.env.DRY_RUN === '1') return dryRun();
  const plan = await prepareUpgrades(await readConfig());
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
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { prepareUpgrades, verifyAll, rehearseUpgrade, checkManifestIsolation, prefetchForkState, OLD_REWARDS_ABI,
                   OLD_POOL_ABI, OLD_FACTORY_ABI };
