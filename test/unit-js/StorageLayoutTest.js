const { expect } = require("chai");
const { artifacts } = require("hardhat");

const REWARDS = "contracts/ServiceNodeRewards.sol:ServiceNodeRewards";
const VARIANTS = [
    "contracts/test/TestnetServiceNodeRewards.sol:TestnetServiceNodeRewards",
    "contracts/test/LocalDevnetServiceNodeRewards.sol:LocalDevnetServiceNodeRewards",
    "contracts/test/TestServiceNodeRewardsNoBLS.sol:TestServiceNodeRewardsNoBLS",
];
const MIRROR = "contracts/test/RewardsStorageLayout.sol:RewardsStorageLayout";

/** Returns the compiler's storage layout of the contract with the fully qualified name `fqn`. */
async function storageLayout(fqn) {
    const [sourceName, contractName] = fqn.split(":");
    const buildInfo = await artifacts.getBuildInfo(fqn);
    const layout = buildInfo.output.contracts[sourceName][contractName].storageLayout;
    if (!layout) throw new Error(`the build of ${fqn} has no storage layout`);
    return layout;
}

/**
 * Returns the variables of a storage layout as label, slot, offset, type and size, with the
 * compiler's declaration IDs removed from the type names, so that layouts from different builds
 * compare by the declarations that they name.
 */
function variablesOf(variables, types) {
    return variables.map(({ label, slot, offset, type }) => ({
        label,
        slot,
        offset,
        type: type.replace(/\)\d+/g, ")"),
        numberOfBytes: types[type].numberOfBytes,
    }));
}

// The linked library's node list functions reach the rewards contract's state through
// ServiceNodeRewardsLib.RewardsStorage at slot 0, so the struct must have exactly the contract's
// storage layout.
describe("Storage layout of the rewards contract and its mirror in the library", function () {
    it("has the contract's state variables, in the contract's slots, as the mirror's members", async function () {
        const contract = await storageLayout(REWARDS);
        const mirror = await storageLayout(MIRROR);
        expect(mirror.storage).to.have.length(1);
        const [holder] = mirror.storage;
        expect([holder.slot, holder.offset]).to.deep.equal(["0", 0]);
        const struct = mirror.types[holder.type];
        expect(struct.encoding).to.equal("inplace");

        const expected = variablesOf(contract.storage, contract.types);
        const actual = variablesOf(struct.members, mirror.types);
        expect(actual).to.deep.equal(expected);
    });

    it("is the same in the contract's variants", async function () {
        const contract = await storageLayout(REWARDS);
        const expected = variablesOf(contract.storage, contract.types);
        for (const variant of VARIANTS) {
            const layout = await storageLayout(variant);
            expect(variablesOf(layout.storage, layout.types), variant).to.deep.equal(expected);
        }
    });
});
