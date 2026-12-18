// Writes the node map that grandfather-seeds.js reads: one line per node in oxend's node list at
// the grandfather cutoff, with the node's BN254 key (128 hex characters, X then Y), its Ed25519
// public key (64 hex characters) and its operator's beneficiary (the first contributor's
// beneficiary), separated by single spaces and sorted by Ed25519 public key.
//
// The two inputs are oxend's JSON-RPC responses, saved whole, from an oxend that has synced to the
// last block before the cutoff and no further: start it with `--debug-max-sync-height` set to that
// block's height plus one, and once it has stopped syncing call `get_service_nodes` (the nodes in
// oxend's list) and `bls_exit_liquidation_list` (the nodes that oxend has removed but that may still
// be in the rewards contract).
//
//   node scripts/grandfather-map.js service_nodes.json exit_list.json > grandfather-map.txt

const fs = require('fs');
const { ethers } = require('ethers');

/** Returns the map's text for the `get_service_nodes` and `bls_exit_liquidation_list` responses. */
function nodeMap(serviceNodes, exitList) {
  const nodes = [
    ...serviceNodes.result.service_node_states.map((info) => ({ info, source: 'get_service_nodes' })),
    ...exitList.result.map((entry) => ({ info: entry.info, source: 'bls_exit_liquidation_list' })),
  ];
  const lines = nodes.map(({ info, source }) => {
    if (!info.contributors || info.contributors.length === 0)
      throw new Error(`${source} node ${info.service_node_pubkey} has no contributors`);
    return [info.pubkey_bls.toLowerCase(), info.service_node_pubkey.toLowerCase(),
            ethers.getAddress(info.contributors[0].beneficiary)];
  });
  lines.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return lines.map((fields) => fields.join(' ') + '\n').join('');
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
