const { ethers, artifacts } = require("hardhat");

// Proxy options for a contract that links external libraries
const LINKED_LIBRARIES = { unsafeAllowLinkedLibraries: true };

/**
 * Deploy every external library that the bytecode of contract `name` links, from `deployer` (the
 * default signer if unset), and return their addresses keyed by each library's fully qualified
 * name, the form that the `libraries` options of `getContractFactory` and of explorer
 * verification take.  If `transactions` is given, each library's deployment transaction hash is
 * recorded in it under the same key.
 * @param {string} name
 * @param {*} [deployer]
 * @param {Object<string, string>} [transactions]
 * @returns {Promise<Object<string, string>>}
 */
async function deployLinkedLibraries(name, deployer, transactions) {
    const { linkReferences } = await artifacts.readArtifact(name);
    const libraries = {};
    for (const [source, file] of Object.entries(linkReferences)) {
        for (const library of Object.keys(file)) {
            const fullName = `${source}:${library}`;
            const deployed = await (await ethers.getContractFactory(fullName, deployer)).deploy();
            libraries[fullName] = await deployed.getAddress();
            if (transactions) transactions[fullName] = deployed.deploymentTransaction().hash;
        }
    }
    return libraries;
}

/**
 * Get the contract factory for `name`, deploying every external library its bytecode links from
 * `deployer` (the default signer if unset)
 * @param {string} name
 * @param {*} [deployer]
 * @returns {Promise<*>}
 */
async function linkedFactory(name, deployer) {
    return ethers.getContractFactory(name, { libraries: await deployLinkedLibraries(name, deployer) });
}

module.exports = { deployLinkedLibraries, linkedFactory, LINKED_LIBRARIES };
