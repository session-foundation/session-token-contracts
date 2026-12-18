// The mainnet settings of the upgrade scripts (deploy-implementations.js and grandfather-seeds.js):
// Arbitrum One's grandfather cutoff and the map of oxend's nodes at the last oxen block before it.
// The cutoff and the map go together: the map describes the nodes at the cutoff, so a different
// cutoff needs a new map, and both are changed here.

const path = require('path');

const MAINNET = {
  chainId: 42161n,
  /// 2026-12-16 00:00:00 UTC
  grandfatherCutoff: 1797379200n,
  nodeMap: path.join(__dirname, 'grandfather-map-mainnet.txt'),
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
