// Explorer verification uploads a contract's source to a public service, so the scripts that
// verify refuse to on a network where no explorer can know the contract: Hardhat's in-process
// network (including a fork of a real one), a local node, or a private development chain.

const LOCAL_NETWORKS = ['hardhat', 'localhost'];
const LOCAL_CHAIN_IDS = [31337n, 1337n];

/**
 * Throws unless `hre`'s network is one whose contracts a public explorer can verify, that is,
 * unless it is neither a local network by name nor one with a local chain ID.
 */
async function refuseLocalNetwork(hre) {
  const { chainId } = await hre.ethers.provider.getNetwork();
  if (LOCAL_NETWORKS.includes(hre.network.name) || LOCAL_CHAIN_IDS.includes(chainId))
    throw new Error(`refusing to verify on network ${hre.network.name} (chain ${chainId}), which has no public explorer`);
}

module.exports = { refuseLocalNetwork };
