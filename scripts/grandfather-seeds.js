// Builds the grandfather entries that the owner seeds with `seedGrandfathered` when the rewards
// contract is upgraded, and the owner's transactions that seed them.
//
// The upgrade adds FOLD and starts recording grandfather entries, but the deployed contract kept
// running from the cutoff until the upgrade and recorded none.  This script works out the entries
// that the upgraded contract would hold if it had been running since the cutoff, by replaying the
// deployed contract's registrations and exits from the cutoff on, under the upgraded contract's
// rules (`_useGrandfathered` and `_exitNode` in ServiceNodeRewardsLib.sol):
//
//  - A SESH node that leaves, whether by exit or liquidation, is listed for its operator's
//    beneficiary until `grandfatherWindow` after it left, if it was registered before the cutoff
//    or is staked as a grandfathered node.
//  - A node registering in SESH must have an entry for its operator's beneficiary that has not
//    expired; it is then staked as a grandfathered node.  Any other SESH registration would have
//    been refused, so it changes no entry, and its later exit changes none either.
//
// The nodes registered before the cutoff that leave after it are only known to the deployed
// contract's exit events by their BN254 key, so their Ed25519 public keys and operator
// beneficiaries come from oxend's node list at the cutoff: the results of `get_service_nodes` and
// of `bls_exit_liquidation_list` at the last block before the cutoff.  An exit of a node registered
// before the cutoff whose BN254 key is in neither list stops the script.  The script also compares
// every node of those lists that is still in the contract, with the registration it had at the
// cutoff, against the contract's record of it, and reports every difference.
//
// An entry whose window ended before the end block is listed but not seeded.  Leaving it out
// changes nothing that the contract decides: an expired entry and a missing one refuse a SESH
// registration alike, and a later exit of that node is decided by its registration time or a staked
// entry, not by an expired one.
//
// It reads the chain only: it sends no transaction and needs no key.  The events are read up to
// the end block, or up to the contract's upgrade if that comes first, since from then on the
// upgraded contract records entries itself.
//
//   SNAPSHOT=service_nodes.json EXIT_LIST=exit_list.json GRANDFATHER_CUTOFF=... SN_REWARDS=0x... \
//     npx hardhat run scripts/grandfather-seeds.js --network <network>
//
// Environment:
//   SN_REWARDS          the ServiceNodeRewards proxy
//   GRANDFATHER_CUTOFF  the cutoff, as a unix time
//   SNAPSHOT            oxend's `get_service_nodes` JSON-RPC response at the cutoff
//   EXIT_LIST           oxend's `bls_exit_liquidation_list` JSON-RPC response at the same block
//   END_BLOCK           optional: the last block to read events from (default: the latest)
//   JSON_OUT            optional: a file to write the JSON result to (default: printed)
//
// The list printed first is meant to be published, so that anyone can check the seeds against the
// chain.

const fs = require('fs');
const { ethers } = require('ethers');
const prefetch = require('./fork-prefetch');

/// The expiry of the entry of a node that is staked as a grandfathered node.
const STAKED = 2n ** 64n - 1n;
/// The window that the upgrade sets, used if the contract has not been upgraded yet.
const DEFAULT_WINDOW = 21n * 24n * 60n * 60n;
/// The most blocks that one eth_getLogs query for one event covers; the public Arbitrum One
/// endpoint refuses wider ranges.
const LOG_RANGE = 10_000_000;
/// The most entries in one seedGrandfathered transaction: each costs about 25,000 gas, so a batch
/// stays far below Arbitrum One's transaction gas limit.
const SEED_BATCH = 500;

const EVENTS = new ethers.Interface([
  'event NewServiceNodeV2(uint64 indexed serviceNodeID, address initiator, (uint256 X, uint256 Y) pubkey, ' +
    '(uint256 serviceNodePubkey, uint256 serviceNodeSignature1, uint256 serviceNodeSignature2, uint16 fee) serviceNode, ' +
    '((address addr, address beneficiary) staker, uint256 stakedAmount)[] contributors)',
  'event ServiceNodeExit(uint64 indexed serviceNodeID, address initiator, uint256 returnedAmount, (uint256 X, uint256 Y) pubkey)',
  'event ServiceNodeLiquidated(uint64 indexed serviceNodeID, address initiator, (uint256 X, uint256 Y) pubkey)',
  'event Upgraded(address indexed implementation)',
]);

const REWARDS = new ethers.Interface([
  'function owner() view returns (address)',
  'function grandfatherWindow() view returns (uint256)',
  'function ed25519ToServiceNodeID(uint256) view returns (uint64)',
  'function serviceNodes(uint64) view returns ((uint64 next, uint64 prev, address operator, (uint256 X, uint256 Y) blsPubkey, ' +
    'uint256 addedTimestamp, uint256 leaveRequestTimestamp, uint256 latestLeaveRequestTimestamp, uint256 deposit, ' +
    '((address addr, address beneficiary) staker, uint256 stakedAmount)[] contributors, uint256 ed25519Pubkey))',
  'function seedGrandfathered((uint256 ed25519Pubkey, (address beneficiary, uint64 expiry) entry)[] seeds)',
]);

/** Returns the 32-byte hex form, without 0x, of an Ed25519 public key held as a uint256. */
const ed25519Hex = (value) => ethers.toBeHex(value, 32).slice(2);

/** Returns the 64-byte hex form, without 0x, of a BN254 point, as oxend gives it: X || Y. */
const bn254Hex = ({ X, Y }) => ethers.toBeHex(X, 32).slice(2) + ethers.toBeHex(Y, 32).slice(2);

const date = (seconds) => new Date(Number(seconds) * 1000).toISOString().replace('T', ' ').replace(/\.000Z$/, ' UTC');

/**
 * Returns oxend's nodes at the cutoff, from the `get_service_nodes` and `bls_exit_liquidation_list`
 * responses, by BN254 key: each with its Ed25519 public key (hex), its operator beneficiary (the
 * first contributor's beneficiary), and the list it came from.
 */
function loadSnapshot(serviceNodes, exitList) {
  const nodes = new Map();
  const add = (info, source) => {
    const key = info.pubkey_bls.toLowerCase();
    const contributors = info.contributors || [];
    if (!/^[0-9a-f]{128}$/.test(key)) throw new Error(`${source} node ${info.service_node_pubkey}: bad pubkey_bls ${info.pubkey_bls}`);
    if (contributors.length === 0) throw new Error(`${source} node ${info.service_node_pubkey} has no contributors`);
    if (nodes.has(key)) throw new Error(`BN254 key ${key} is in the snapshot twice`);
    nodes.set(key, {
      ed25519: info.service_node_pubkey.toLowerCase(),
      beneficiary: ethers.getAddress(contributors[0].beneficiary),
      source,
    });
  };
  for (const info of serviceNodes.result.service_node_states) add(info, 'get_service_nodes');
  for (const entry of exitList.result) add(entry.info, `bls_exit_liquidation_list (${entry.type})`);
  return nodes;
}

/** Returns the first block whose timestamp is at least `timestamp`. */
async function blockAtOrAfter(remote, timestamp, latest) {
  const time = async (number) => {
    const [block] = await remote([{ method: 'eth_getBlockByNumber', params: [ethers.toQuantity(number), false] }]);
    return BigInt(block.timestamp);
  };
  if ((await time(latest)) < timestamp) throw new Error(`no block at or after ${timestamp} yet`);
  let low = 0, high = latest;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((await time(middle)) >= timestamp) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Returns the logs of `event` from `address` in blocks `from` to `to`, querying in ranges. */
async function getLogs(remote, address, event, from, to) {
  const requests = [];
  for (let start = from; start <= to; start += LOG_RANGE) {
    const end = Math.min(to, start + LOG_RANGE - 1);
    requests.push({ method: 'eth_getLogs', params: [{ address, topics: [EVENTS.getEvent(event).topicHash],
      fromBlock: ethers.toQuantity(start), toBlock: ethers.toQuantity(end) }] });
  }
  return (await remote(requests)).flat();
}

/**
 * Replays `events` (decoded, in chain order, each with `name`, `args`, `id`, `block` and `time`)
 * under the upgraded contract's rules, from oxend's nodes at the cutoff (`snapshot`, as
 * `loadSnapshot` returns it), and returns every Ed25519 public key that the events concern, with
 * the entry that the upgraded contract would hold for it (or none) and its history, one line per
 * event.  Throws, naming them, if nodes registered before the cutoff that leave are missing from
 * the snapshot.
 */
function replay(snapshot, events, window) {
  const keys = new Map();   // Ed25519 hex -> { entry, history }
  const nodes = new Map();  // node ID -> { ed25519, beneficiary, registered, beforeCutoff }
  const missing = [];
  const keyState = (ed25519) => {
    if (!keys.has(ed25519)) keys.set(ed25519, { entry: null, history: [] });
    return keys.get(ed25519);
  };

  for (const event of events) {
    const id = event.args.serviceNodeID;
    if (event.name === 'NewServiceNodeV2') {
      const ed25519 = ed25519Hex(event.args.serviceNode.serviceNodePubkey);
      const beneficiary = event.args.contributors[0].staker.beneficiary;
      const state = keyState(ed25519);
      const entry = state.entry;
      let refusal = null;
      if (!entry) refusal = 'it had no grandfather entry';
      else if (entry.beneficiary !== beneficiary)
        refusal = `its operator beneficiary differs from the grandfathered beneficiary ${entry.beneficiary}`;
      else if (entry.expiry < event.time) refusal = `its window had ended ${date(entry.expiry)}`;
      if (refusal) {
        state.history.push(`registered ${date(event.time)} as node ${id} for beneficiary ${beneficiary}, ` +
                           `which the upgraded contract would have refused: ${refusal}`);
      } else {
        entry.expiry = STAKED;
        state.history.push(`re-registered ${date(event.time)} as node ${id} for the same beneficiary`);
      }
      nodes.set(id, { ed25519, beneficiary, registered: !refusal, beforeCutoff: false });
    } else if (event.name === 'ServiceNodeExit') {
      let node = nodes.get(id);
      if (!node) {
        const known = snapshot.get(bn254Hex(event.args.pubkey));
        if (!known) {
          missing.push(`node ${id}, BN254 key ${bn254Hex(event.args.pubkey)}, left ${date(event.time)} (block ${event.block})`);
          continue;
        }
        node = { ed25519: known.ed25519, beneficiary: known.beneficiary, registered: true, beforeCutoff: true };
      }
      nodes.delete(id);
      const state = keyState(node.ed25519);
      const how = `${event.liquidated ? 'liquidation' : 'exit'} of node ${id}${node.beforeCutoff ? ', registered before the cutoff' : ''}`;
      if (!node.registered) {
        state.history.push(`left ${date(event.time)} (${how}), which changes nothing as the node would not have been registered`);
      } else if (node.beforeCutoff || state.entry?.expiry === STAKED) {
        state.entry = { beneficiary: node.beneficiary, expiry: event.time + window };
        state.history.push(`left ${date(event.time)} (${how})`);
      } else {
        state.history.push(`left ${date(event.time)} (${how}), which lists no node that is not grandfathered`);
      }
    }
  }
  if (missing.length)
    throw new Error(`nodes registered before the cutoff that left are missing from the snapshot:\n  ${missing.join('\n  ')}`);
  return keys;
}

/**
 * Compares every snapshot node that is still in the contract under its registration from before
 * the cutoff with the contract's record of it, at `blockTag`, and returns the differences, and the
 * snapshot nodes that are not in the contract at all.
 */
async function checkSnapshot(remote, rewards, snapshot, cutoff, blockTag, leftAfterCutoff) {
  const call = (data) => ({ method: 'eth_call', params: [{ to: rewards, data }, blockTag] });
  const entries = [...snapshot.entries()];
  const ids = (await remote(entries.map(([, node]) =>
    call(REWARDS.encodeFunctionData('ed25519ToServiceNodeID', ['0x' + node.ed25519])))))
    .map((result) => REWARDS.decodeFunctionResult('ed25519ToServiceNodeID', result)[0]);
  const present = entries.map((entry, i) => [...entry, ids[i]]).filter(([, , id]) => id !== 0n);
  const records = (await remote(present.map(([, , id]) => call(REWARDS.encodeFunctionData('serviceNodes', [id])))))
    .map((result) => REWARDS.decodeFunctionResult('serviceNodes', result)[0]);
  const mismatches = [];
  const notInContract = entries.filter((_, i) => ids[i] === 0n && !leftAfterCutoff.has(entries[i][1].ed25519))
    .map(([, node]) => `${node.ed25519} (${node.source})`);
  let compared = 0;
  present.forEach(([key, node, id], i) => {
    const sn = records[i];
    if (sn.addedTimestamp >= cutoff) return;
    compared += 1;
    const problems = [];
    if (ed25519Hex(sn.ed25519Pubkey) !== node.ed25519) problems.push(`Ed25519 ${ed25519Hex(sn.ed25519Pubkey)}`);
    if (bn254Hex(sn.blsPubkey) !== key) problems.push(`BN254 key ${bn254Hex(sn.blsPubkey)}`);
    const beneficiary = sn.contributors.length ? sn.contributors[0].staker.beneficiary : '(no contributors)';
    if (beneficiary !== node.beneficiary) problems.push(`operator beneficiary ${beneficiary}, oxend ${node.beneficiary}`);
    if (problems.length) mismatches.push(`node ${id}, Ed25519 ${node.ed25519}: contract has ${problems.join('; ')}`);
  });
  return { compared, mismatches, notInContract };
}

/**
 * Builds the seeds for the rewards proxy `rewards`, reading the chain through `remote` (a function
 * that sends JSON-RPC requests, `{ method, params }`, and returns their results in order).
 * `snapshot` and `exitList` are oxend's responses, `cutoff` the cutoff as a unix time, `endBlock`
 * the last block to read (default: the latest).  Returns the seeds, the entries left out because
 * their window ended before the end block, the other keys considered and not seeded, the
 * consistency check's result and the owner's transactions.
 */
async function buildSeeds({ remote, rewards, snapshot: snapshotJson, exitList, cutoff, endBlock, log = () => {} }) {
  rewards = ethers.getAddress(rewards);
  cutoff = BigInt(cutoff);
  const snapshot = loadSnapshot(snapshotJson, exitList);
  const [latestHex] = await remote([{ method: 'eth_blockNumber', params: [] }]);
  const end = endBlock === undefined ? Number(BigInt(latestHex)) : Number(endBlock);
  const blockTag = ethers.toQuantity(end);
  const [endHeader] = await remote([{ method: 'eth_getBlockByNumber', params: [blockTag, false] }]);
  const endTime = BigInt(endHeader.timestamp);
  const cutoffBlock = await blockAtOrAfter(remote, cutoff, end);
  log(`cutoff ${date(cutoff)} is block ${cutoffBlock}; reading events to block ${end}`);

  const logs = {};
  for (const name of ['NewServiceNodeV2', 'ServiceNodeExit', 'ServiceNodeLiquidated', 'Upgraded'])
    logs[name] = await getLogs(remote, rewards, name, cutoffBlock, end);
  const position = (entry) => [BigInt(entry.blockNumber), BigInt(entry.logIndex)];
  const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  const upgrade = logs.Upgraded.length ? logs.Upgraded.map(position).sort((a, b) => (before(a, b) ? -1 : 1))[0] : null;
  if (upgrade) log(`the contract was upgraded in block ${upgrade[0]}; events from then on are not replayed`);

  const liquidations = new Set(logs.ServiceNodeLiquidated.map((entry) => `${entry.transactionHash}:${entry.topics[1]}`));
  const events = [...logs.NewServiceNodeV2, ...logs.ServiceNodeExit]
    .filter((entry) => !upgrade || before(position(entry), upgrade))
    .sort((a, b) => (before(position(a), position(b)) ? -1 : 1));
  const blocks = [...new Set(events.map((entry) => entry.blockNumber))];
  const headers = await remote(blocks.map((block) => ({ method: 'eth_getBlockByNumber', params: [block, false] })));
  const times = new Map(blocks.map((block, i) => [block, BigInt(headers[i].timestamp)]));
  const decoded = events.map((entry) => {
    const parsed = EVENTS.parseLog(entry);
    return { name: parsed.name, args: parsed.args, block: Number(BigInt(entry.blockNumber)), time: times.get(entry.blockNumber),
             liquidated: liquidations.has(`${entry.transactionHash}:${entry.topics[1]}`) };
  });

  const read = async (fn, args = []) => {
    const [result] = await remote([{ method: 'eth_call', params: [{ to: rewards, data: REWARDS.encodeFunctionData(fn, args) }, blockTag] }]);
    return REWARDS.decodeFunctionResult(fn, result)[0];
  };
  let window = DEFAULT_WINDOW;
  try {
    window = await read('grandfatherWindow');
  } catch {
    log(`the contract has no grandfatherWindow yet; using the upgrade's ${DEFAULT_WINDOW} seconds`);
  }
  const owner = await read('owner');

  const keys = replay(snapshot, decoded, window);
  const seeds = [], expired = [], notSeeded = [];
  for (const [ed25519, state] of [...keys.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const listed = state.entry && { ed25519Pubkey: '0x' + ed25519, beneficiary: state.entry.beneficiary,
                                    expiry: state.entry.expiry, history: state.history };
    if (listed && listed.expiry < endTime) expired.push(listed);
    else if (listed) seeds.push(listed);
    else notSeeded.push({ ed25519Pubkey: '0x' + ed25519, history: state.history });
  }
  const leftAfterCutoff = new Set(decoded.filter((e) => e.name === 'ServiceNodeExit').map((e) => {
    const known = snapshot.get(bn254Hex(e.args.pubkey));
    return known ? known.ed25519 : null;
  }));
  const check = await checkSnapshot(remote, rewards, snapshot, cutoff, blockTag, leftAfterCutoff);

  const transactions = [];
  for (let start = 0; start < seeds.length; start += SEED_BATCH) {
    const batch = seeds.slice(start, start + SEED_BATCH);
    transactions.push({
      description: `ServiceNodeRewards.seedGrandfathered(${batch.length} entries, ${start + 1} to ${start + batch.length})`,
      from: owner,
      to: rewards,
      data: REWARDS.encodeFunctionData('seedGrandfathered',
        [batch.map((s) => ({ ed25519Pubkey: s.ed25519Pubkey, entry: { beneficiary: s.beneficiary, expiry: s.expiry } }))]),
    });
  }
  return {
    rewards, cutoff, cutoffBlock, endBlock: end, upgradeBlock: upgrade ? Number(upgrade[0]) : null, window,
    endTime, snapshotNodes: snapshot.size, events: decoded.length, seeds, expired, notSeeded, check, transactions,
  };
}

/** Returns the published list for `result`. */
function formatList(result) {
  const lines = [
    `Grandfather seeds for the rewards contract ${result.rewards}`,
    `cutoff ${result.cutoff} (${date(result.cutoff)}), first block at or after it ${result.cutoffBlock}`,
    `events read to block ${result.endBlock}` + (result.upgradeBlock ? `, stopping at the upgrade in block ${result.upgradeBlock}` : ''),
    `grandfather window ${result.window} seconds; ${result.snapshotNodes} nodes in oxend's list at the cutoff; ${result.events} events`,
    '',
    `Seeded (${result.seeds.length}):`,
  ];
  for (const seed of result.seeds) {
    const expiry = seed.expiry === STAKED ? 'staked' : `expires ${date(seed.expiry)}`;
    lines.push(`  ${seed.ed25519Pubkey.slice(2)}  ${seed.beneficiary}  ${expiry}`);
    for (const line of seed.history) lines.push(`      ${line}`);
  }
  lines.push('', `Not seeded because the window ended before block ${result.endBlock} (${result.expired.length}):`);
  for (const entry of result.expired) {
    lines.push(`  ${entry.ed25519Pubkey.slice(2)}  ${entry.beneficiary}`);
    for (const line of entry.history) lines.push(`      ${line}`);
    lines.push(`      its window ended ${date(entry.expiry)}, so it needs no entry`);
  }
  lines.push('', `Considered and not seeded (${result.notSeeded.length}):`);
  for (const key of result.notSeeded) {
    lines.push(`  ${key.ed25519Pubkey.slice(2)}`);
    for (const line of key.history) lines.push(`      ${line}`);
  }
  lines.push('', `Consistency check: ${result.check.compared} nodes of oxend's list still in the contract under their ` +
                 `registration from before the cutoff compared, ${result.check.mismatches.length} differences`);
  for (const mismatch of result.check.mismatches) lines.push(`  ${mismatch}`);
  lines.push(`Nodes of oxend's list that are not in the contract and did not leave it after the cutoff: ` +
             `${result.check.notInContract.length}`);
  for (const node of result.check.notInContract) lines.push(`  ${node}`);
  return lines.join('\n');
}

/** Converts bigints to decimal strings, for printing as JSON. */
const plain = (value) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));

async function main() {
  const hre = require('hardhat');
  const env = (name) => {
    if (!process.env[name]) throw new Error(`${name} must be set`);
    return process.env[name];
  };
  const remote = hre.network.config.url && !['hardhat', 'localhost'].includes(hre.network.name)
    ? prefetch.remoteBatch(hre.network.config.url, { log: console.error })
    : async (requests) => Promise.all(requests.map(({ method, params }) => hre.network.provider.send(method, params)));
  const result = await buildSeeds({
    remote,
    rewards: env('SN_REWARDS'),
    snapshot: JSON.parse(fs.readFileSync(env('SNAPSHOT'), 'utf8')),
    exitList: JSON.parse(fs.readFileSync(env('EXIT_LIST'), 'utf8')),
    cutoff: env('GRANDFATHER_CUTOFF'),
    endBlock: process.env.END_BLOCK,
    log: console.error,
  });
  console.log(formatList(result));
  const withReason = (entries) => entries.map(({ history, ...entry }) => ({ ...entry, reason: history }));
  const json = JSON.stringify(plain({ ...result, seeds: withReason(result.seeds), expired: withReason(result.expired) }), null, 2);
  if (process.env.JSON_OUT) fs.writeFileSync(process.env.JSON_OUT, json + '\n');
  else console.log('\n' + json);
  if (result.check.mismatches.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { buildSeeds, formatList, loadSnapshot, replay, STAKED, DEFAULT_WINDOW };
