// The mainnet settings of the upgrade scripts (deploy-implementations.js and grandfather-seeds.js):
// Arbitrum One's grandfather cutoff, the map of oxend's nodes at the last oxen block before it, and
// the contract entries that oxend did not know.
// The cutoff and the map go together: the map describes the nodes at the cutoff, so a different
// cutoff needs a new map, and both are changed here.

const path = require('path');

const MAINNET = {
  chainId: 42161n,
  /// 2026-12-16 00:00:00 UTC
  grandfatherCutoff: 1797379200n,
  nodeMap: path.join(__dirname, 'grandfather-map-mainnet.txt'),
  // These are entries of the rewards contract that oxend never knew as nodes: five registrations
  // that the oxen chain rejected in May 2025 and two nodes that oxend purged then.  oxend 11.4.0
  // credited their stakes back, but the entries stayed in the contract until they were removed with
  // signed exits on 2026-12-18, after the cutoff.  They were never nodes that could run, so they
  // get no grandfather entry.  They are not in the node map, which lists the nodes that oxend knew,
  // so grandfather-seeds.js needs them named here to tell them from a node missing from the map.
  // Each is the BN254 key that the contract held (X then Y), with its contract ID for the reader.
  unknownToOxend: [
    { id: 682, bn254: '021de04d15e24f60ecd8b65da60a12ca9665ee84cfafb709175f8485238a606528d32b167237047160b307f7597afd3c43ae3d211fe9d25c07cc18b10bcfdfd2' },
    { id: 1545, bn254: '30449e267227f64ee1a31425d07cdbe9c94188ce90d1c5e5373f983ecd9339be2fde5b6d1251eb99f06bd4b0b7ff39a85603b700c43892954557587971576ade' },
    { id: 1774, bn254: '0c40f1c16f819b15bcace9066641518c9de1f726e379586d6ed2ca22710cebfa0fa9a10f7dc565bd2f1f319f8407c63c0ddd9ae1b8511bdb302eadd1e2b03f6b' },
    { id: 1775, bn254: '0db6d3e6b4b6a37323a5637a69b91d34a0e2c920d54a71d0f1c89d43ece1d52c2c173ce267dc081cc9e1ad9d9e83eba6bb3e7377d3be78ac100d6a84141c1e7d' },
    { id: 1776, bn254: '23e340d4682c4fa1bd91580ccb5c66aa87463c5de6197b6c505282964c2a29a62d2e4c27db3c565fbba52f244d5524b335dc6ed9bd365d140835daf96f5146db' },
    { id: 1869, bn254: '0685f9ee1b64ab54f33dcd3ff96a90bb7416a7a1d6c77c84f819225527725011104e8e2be70ab5cecda2c9bf1d67a1048bac5d8c0b1abf1781dd162e1e835305' },
    { id: 1870, bn254: '08e2b2207473fbfe95435c15a94126ab1db0e5e16693792f64927795af2f66821b4f94ab6302947d5d813edce2bb141b0fd0062cabccc29422198bfcb76e923f' },
  ],
};

/**
 * Returns the grandfather cutoff to use on the chain `chainId`, given `configured`, the value of
 * GRANDFATHER_CUTOFF (undefined or empty if it is not set).  On Arbitrum One the cutoff is the
 * mainnet one, which `configured` may repeat but not change; elsewhere `configured` is required.
 * `log` is told when the mainnet cutoff is used by default.
 */
function grandfatherCutoff(chainId, configured, log = () => {}) {
  const given = configured === undefined || configured === '' ? undefined : BigInt(configured);
  if (BigInt(chainId) !== MAINNET.chainId) {
    if (given === undefined) throw new Error('GRANDFATHER_CUTOFF must be set');
    return given;
  }
  if (given === undefined) {
    log(`GRANDFATHER_CUTOFF not set: using the mainnet cutoff ${MAINNET.grandfatherCutoff}`);
    return MAINNET.grandfatherCutoff;
  }
  if (given !== MAINNET.grandfatherCutoff)
    throw new Error(`GRANDFATHER_CUTOFF ${given} differs from the mainnet cutoff ${MAINNET.grandfatherCutoff}: the ` +
                    'cutoff and the committed node map go together, and are changed in scripts/mainnet.js');
  return given;
}

module.exports = { MAINNET, grandfatherCutoff };
