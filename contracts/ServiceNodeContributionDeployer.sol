// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "./ServiceNodeContribution.sol";

/// @title Service Node Contribution Deployer
/// @notice Deploys contribution contracts for `ServiceNodeContributionFactory`, which can't hold
/// their code without exceeding the 24,576-byte code size limit.
library ServiceNodeContributionDeployer {
    function deploy(address stakingRewardsContract,
                    uint256 maxContributors,
                    BN256G1.G1Point calldata key,
                    IServiceNodeRewards.BLSSignatureParams calldata sig,
                    IServiceNodeRewards.ServiceNodeParams calldata params,
                    IServiceNodeRewards.ReservedContributor[] calldata reserved,
                    address operator,
                    bool manualFinalize,
                    uint256 minContribution
    ) external returns (ServiceNodeContribution) {
        return new ServiceNodeContribution(stakingRewardsContract, maxContributors, key, sig, params,
                                           reserved, operator, manualFinalize, minContribution);
    }
}
