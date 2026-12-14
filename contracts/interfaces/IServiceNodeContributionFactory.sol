// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "./IServiceNodeRewards.sol";

interface IServiceNodeContributionFactory {
    function stakingRewardsContract()   external view returns (IServiceNodeRewards);
    function deployedContracts(address) external view returns (bool);

    function deploy(bytes32[3] calldata key,
                    bytes32[6] calldata sig,
                    IServiceNodeRewards.ServiceNodeParams calldata params,
                    IServiceNodeRewards.ReservedContributor[] calldata reserved,
                    bool manualFinalize) external returns (address result);

    function deployNewToken(bytes32[3] calldata key,
                            bytes32[6] calldata sig,
                            IServiceNodeRewards.ServiceNodeParams calldata params,
                            IServiceNodeRewards.ReservedContributor[] calldata reserved,
                            bool manualFinalize) external returns (address result);

    function deployFor(address operator,
                       bytes32[3] calldata key,
                       bytes32[6] calldata sig,
                       IServiceNodeRewards.ServiceNodeParams calldata params,
                       IServiceNodeRewards.ReservedContributor[] calldata reserved,
                       bool manualFinalize) external returns (address result);

    function deployForNewToken(address operator,
                               bytes32[3] calldata key,
                               bytes32[6] calldata sig,
                               IServiceNodeRewards.ServiceNodeParams calldata params,
                               IServiceNodeRewards.ReservedContributor[] calldata reserved,
                               bool manualFinalize) external returns (address result);

    function owns(address contractAddress) external view returns (bool);
}
