require("@nomicfoundation/hardhat-toolbox");
require('@openzeppelin/hardhat-upgrades');
require("hardhat-diamond-abi");
require("@nomicfoundation/hardhat-verify");

require("dotenv/config");

const fs = require("fs");
const path = require("path");

const arb_sepolia_account = process.env.ARB_SEPOLIA_PRIVATE_KEY ? [process.env.ARB_SEPOLIA_PRIVATE_KEY] : [];
const arb_account = process.env.ARB_PRIVATE_KEY ? [process.env.ARB_PRIVATE_KEY] : [];
const eth_account = process.env.ETH_PRIVATE_KEY ? [process.env.ETH_PRIVATE_KEY] : [];
const devnet_account = process.env.DEVNET_PRIVATE_KEY ? [process.env.DEVNET_PRIVATE_KEY] : [];

function requiredNumber(name) {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be set to a positive integer when FORK_URL is set`);
  return value;
}

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  networks: {
      hardhat: {
         // Prague is the first hardfork with the EIP-2537 BLS12-381 precompiles.  Osaka is not
         // used because it caps a transaction at 2^24 gas (EIP-7825), while Arbitrum One allows
         // 32M gas per transaction.
         hardfork: "prague",
         // Setting FORK_URL makes the in-process network a fork of a real network, for upgrade dry
         // runs and rehearsals.  It takes the real network's chain ID, because signed messages
         // include it, and a pinned block, so that the fork's state is fixed and cached.
         ...(process.env.FORK_URL && {
            chainId: requiredNumber("FORK_CHAIN_ID"),
            forking: {
               url: process.env.FORK_URL,
               blockNumber: requiredNumber("FORK_BLOCK"),
               httpHeaders: { "User-Agent": "eth-sn-contracts-fork" },
            },
         }),
      },
      arbitrum: {
         url: "https://arb1.arbitrum.io/rpc",
         chainId: 42161,
         accounts: arb_account,
      },
      sepolia: {
        url: "https://ethereum-sepolia-rpc.publicnode.com",
        chainId: 11155111,
        accounts: arb_sepolia_account,
      },
      arbitrumSepolia: {
         url: "https://sepolia-rollup.arbitrum.io/rpc",
         chainId: 421614,
         accounts: arb_sepolia_account,
      },
      mainnet: {
          url: "http://10.24.0.1/eth",  // Private Session foundation VPN address
          chainId: 1,
          accounts: eth_account,
      },
      devnet: {
          url: "http://10.24.0.15:8545", // `geth --dev` running on Angus
          chainId: 1337,
          accounts: devnet_account,
      },
  },
  solidity: {
    compilers: [{
      version: '0.8.39',
      settings: {
        // The contracts use the EIP-2537 precompiles, which Arbitrum One has had since ArbOS 50;
        // the Cancun opcodes (MCOPY and PUSH0 among them) have been available since ArbOS 20.
        evmVersion: 'cancun',
        optimizer: {
          enabled: true,
          runs: 200,
        },
        metadata: {
          // do not include the metadata hash, since this is machine dependent
          // and we want all generated code to be deterministic
          // https://docs.soliditylang.org/en/v0.7.6/metadata.html
          bytecodeHash: 'none',
        },
      },
    }],
    // The legacy contracts stand in for the contracts deployed before the switch to BLS12-381, so
    // they are built as those were: with solc 0.8.30 and paris, hardhat's default EVM version for
    // it.  Hardhat applies `overrides` only when the compilers are given as a `compilers` list.
    overrides: Object.fromEntries(
      fs.readdirSync(path.join(__dirname, 'contracts/test/legacy'), { recursive: true })
        .filter((file) => file.endsWith('.sol'))
        .map((file) => [`contracts/test/legacy/${file}`, {
          version: '0.8.30',
          settings: {
            evmVersion: 'paris',
            optimizer: {
              enabled: true,
              runs: 1,
            },
            metadata: {
              bytecodeHash: 'none',
            },
          },
        }]),
    ),
  },
  etherscan: {
    apiKey: {
      mainnet: process.env.ETHERSCAN_API_KEY,
      arbitrum: process.env.ARBISCAN_API_KEY,
      arbitrumOne: process.env.ARBISCAN_API_KEY,
      arbitrumSepolia: process.env.ARBISCAN_API_KEY,
      holesky: process.env.ETHERSCAN_API_KEY,
      sepolia: process.env.ETHERSCAN_API_KEY,
    },
  },
  sourcify: {
    enabled: true,
  },
  diamondAbi: {
    name: "ServiceNodeRewardsCombined",
    include: ["ServiceNodeRewards", "IERC20"],
    // The legacy contracts are copies of the pre-BLS12-381 contracts that exist only for upgrade
    // tests, and must not add their ABI to the deployed contract's.
    exclude: ["contracts/test/legacy/"],
    strict: false,
  },
  paths: {
    tests: "./test/unit-js"
  },
};

