const { ethers, upgrades } = require("hardhat");

/**
 * Get the first event with the given name from the given logs
 * @param {Array<{eventName:string}>} events
 * @param {string} name
 * @returns {*}
 */
function getContractEvent(events, name) {
    return events.find(({eventName}) => eventName === name);
}

/**
 * Deploys the externally linked library that the rewards contract uses and returns the
 * `libraries` option of `getContractFactory` that links it.
 */
async function deployRewardsLibraries() {
    const library = await (await ethers.getContractFactory("SignatureVerifier")).deploy();
    return { SignatureVerifier: await library.getAddress() };
}

/**
 * Deploys `contractName`, which is the rewards contract or one derived from it, behind a proxy and
 * initialises it with `initArgs`.
 */
async function deployRewardsProxy(contractName, initArgs) {
    const libraries = await deployRewardsLibraries();
    const factory = await ethers.getContractFactory(contractName, { libraries });
    return upgrades.deployProxy(factory, initArgs, { unsafeAllowLinkedLibraries: true });
}

module.exports = {
    getContractEvent,
    deployRewardsLibraries,
    deployRewardsProxy,
}
