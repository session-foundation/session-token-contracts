// Writes the node map that grandfather-seeds.js reads: one line per node in oxend's node list at
// the grandfather cutoff, with the node's BN254 key (128 hex characters, X then Y), its Ed25519
// public key (64 hex characters) and its operator's beneficiary (the first contributor's
// beneficiary), separated by single spaces and sorted by Ed25519 public key, after a header of `#`
// comment lines that says which oxen block the map describes.  Everything in the map comes from
// the two inputs, so the same inputs always give the same file.
//
// The two inputs are oxend's JSON-RPC responses, saved whole, from an oxend that has synced to the
// last block before the cutoff and no further: `get_service_nodes` (the nodes in oxend's list) and
// `bls_exit_liquidation_list` (the nodes that oxend has removed but that may still be in the rewards
// contract).
//
//   node scripts/grandfather-map.js service_nodes.json exit_list.json > grandfather-map.txt
//
// scripts/grandfather-map-mainnet.txt is the map for the mainnet cutoff, 2026-12-16 00:00:00 UTC,
// whose last oxen block before it is 2,265,358.  To reproduce it:
//
//  1. Sync a mainnet oxend that stops after that block:
//       oxend --debug-max-sync-height 2265359
//     and wait until its height (`oxend status`, or `get_info`'s `height`) is 2265359, that is, its
//     top block is 2265358.
//  2. Save the two responses:
//       curl -s -X POST http://127.0.0.1:22023/json_rpc \
//         -d '{"jsonrpc":"2.0","id":0,"method":"get_service_nodes"}' > service_nodes.json
//       curl -s -X POST http://127.0.0.1:22023/json_rpc \
//         -d '{"jsonrpc":"2.0","id":0,"method":"bls_exit_liquidation_list"}' > exit_list.json
//  3. Write the map and compare it with the committed one:
//       node scripts/grandfather-map.js service_nodes.json exit_list.json > grandfather-map.txt
//       cmp grandfather-map.txt scripts/grandfather-map-mainnet.txt

const fs = require('fs');
const { ethers } = require('ethers');

/** Returns the map's text for the `get_service_nodes` and `bls_exit_liquidation_list` responses. */
function nodeMap(serviceNodes, exitList) {
  const { height, block_hash: blockHash } = serviceNodes.result;
  if (height === undefined || !blockHash)
    throw new Error('the get_service_nodes response has no height or block_hash, so the block it describes is unknown');
  const listed = serviceNodes.result.service_node_states.map((info) => ({ info, source: 'get_service_nodes' }));
  const removed = exitList.result.map((entry) => ({ info: entry.info, source: 'bls_exit_liquidation_list' }));
  const lines = [...listed, ...removed].map(({ info, source }) => {
    if (!info.contributors || info.contributors.length === 0)
      throw new Error(`${source} node ${info.service_node_pubkey} has no contributors`);
    return [info.pubkey_bls.toLowerCase(), info.service_node_pubkey.toLowerCase(),
            ethers.getAddress(info.contributors[0].beneficiary)];
  });
  lines.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const header = [
    `# The service nodes in the rewards contract as oxend had them at oxen block ${height},`,
    `# block hash ${blockHash}.`,
    '# Columns: BN254 public key (X then Y), Ed25519 public key, operator\'s beneficiary.',
    `# ${listed.length} nodes from oxend's node list and ${removed.length} removed nodes awaiting exit from the contract.`,
    '# Produced by scripts/grandfather-map.js from the get_service_nodes and bls_exit_liquidation_list',
    '# responses of an oxend stopped at that block.',
  ];
  return [...header, ...lines.map((fields) => fields.join(' '))].map((line) => line + '\n').join('');
}

if (require.main === module) {
  const [serviceNodes, exitList] = process.argv.slice(2);
  if (!serviceNodes || !exitList) {
    console.error('usage: node scripts/grandfather-map.js service_nodes.json exit_list.json');
    process.exit(1);
  }
  process.stdout.write(nodeMap(JSON.parse(fs.readFileSync(serviceNodes, 'utf8')), JSON.parse(fs.readFileSync(exitList, 'utf8'))));
}

module.exports = { nodeMap };
