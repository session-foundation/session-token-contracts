const { ethers, artifacts } = require("hardhat");

// Proxy options for a contract that links external libraries
const LINKED_LIBRARIES = { unsafeAllowLinkedLibraries: true };

/**
 * Get the contract factory for `name`, deploying every external library its bytecode links from
 * `deployer` (the default signer if unset)
 * @param {string} name
 * @param {*} [deployer]
 * @returns {Promise<*>}
 */
async function linkedFactory(name, deployer) {
    const { linkReferences } = await artifacts.readArtifact(name);
    const libraries = {};
    for (const file of Object.values(linkReferences)) {
        for (const library of Object.keys(file)) {
            const deployed = await (await ethers.getContractFactory(library, deployer)).deploy();
            libraries[library] = await deployed.getAddress();
        }
    }
    return ethers.getContractFactory(name, { libraries });
}

module.exports = { linkedFactory, LINKED_LIBRARIES };
