// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "./IServiceNodeRewards.sol";

interface IServiceNodeContributionFactory {
    function stakingRewardsContract()   external view returns (IServiceNodeRewards);
    function deployedContracts(address) external view returns (bool);

    function deploySESH(bytes32[3] calldata key,
                        bytes32[6] calldata sig,
                        IServiceNodeRewards.ServiceNodeParams calldata params,
                        IServiceNodeRewards.ReservedContributor[] calldata reserved,
                        bool manualFinalize) external returns (address result);

    function deployFOLD(bytes32[3] calldata key,
                        bytes32[6] calldata sig,
                        IServiceNodeRewards.ServiceNodeParams calldata params,
                        IServiceNodeRewards.ReservedContributor[] calldata reserved,
                        bool manualFinalize) external returns (address result);

    function deployForSESH(address operator,
                           bytes32[3] calldata key,
                           bytes32[6] calldata sig,
                           IServiceNodeRewards.ServiceNodeParams calldata params,
                           IServiceNodeRewards.ReservedContributor[] calldata reserved,
                           bool manualFinalize) external returns (address result);

    function deployForFOLD(address operator,
                           bytes32[3] calldata key,
                           bytes32[6] calldata sig,
                           IServiceNodeRewards.ServiceNodeParams calldata params,
                           IServiceNodeRewards.ReservedContributor[] calldata reserved,
                           bool manualFinalize) external returns (address result);

    function owns(address contractAddress) external view returns (bool);
}
