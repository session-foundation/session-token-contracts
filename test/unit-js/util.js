const { ethers } = require("hardhat");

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
 * Get the contract factory for `name`, linked to a newly deployed BN256G2 library, which
 * ServiceNodeRewards calls
 * @param {string} name
 * @returns {Promise<*>}
 */
async function linkedRewardsFactory(name) {
    const lib = await (await ethers.getContractFactory("BN256G2")).deploy();
    return ethers.getContractFactory(name, { libraries: { BN256G2: await lib.getAddress() } });
}

// Proxy options for a contract that links a library
const LINKED_LIBRARIES = { unsafeAllowLinkedLibraries: true };

/**
 * Get the contribution factory's contract factory, linked to a newly deployed
 * ServiceNodeContributionDeployer library
 * @returns {Promise<*>}
 */
async function linkedContributionFactory() {
    const lib = await (await ethers.getContractFactory("ServiceNodeContributionDeployer")).deploy();
    return ethers.getContractFactory("ServiceNodeContributionFactory",
                                     { libraries: { ServiceNodeContributionDeployer: await lib.getAddress() } });
}

module.exports = {
    getContractEvent,
    linkedRewardsFactory,
    LINKED_LIBRARIES,
    linkedContributionFactory,
}