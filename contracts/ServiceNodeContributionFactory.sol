// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "./ServiceNodeContributionDeployer.sol";
import "./interfaces/IServiceNodeRewards.sol";
import "./interfaces/IServiceNodeContributionFactory.sol";
import "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

contract ServiceNodeContributionFactory is Initializable, Ownable2StepUpgradeable, PausableUpgradeable, IServiceNodeContributionFactory {

    uint256 public constant VERSION = 2;

    IServiceNodeRewards public stakingRewardsContract;

    /// Tracks the contribution contracts that have been deployed from this
    /// factory
    mapping(address => bool) public deployedContracts;

    /// The minimum contribution of contribution contracts deployed from now on
    uint256 public minContribution;

    // Events
    event NewServiceNodeContributionContract(address indexed contributorContract, uint256 serviceNodePubkey, address operator);

    // Errors
    error PositiveNumberRequirement();

    function initialize(address _stakingRewardsContract) public initializer {
        stakingRewardsContract = IServiceNodeRewards(_stakingRewardsContract);
        __Ownable_init(msg.sender);
        __Pausable_init();
    }

    /// @notice Create a new multi-contrib contract, tracked by this factory.
    /// @return result The address of the new multi-contrib contract
    function deploy(BN256G1.G1Point calldata key,
                    IServiceNodeRewards.BLSSignatureParams calldata sig,
                    IServiceNodeRewards.ServiceNodeParams calldata params,
                    IServiceNodeRewards.ReservedContributor[] calldata reserved,
                    bool manualFinalize
    ) external whenNotPaused returns (address result) {
        result = address(ServiceNodeContributionDeployer.deploy(
            address(stakingRewardsContract),
            stakingRewardsContract.maxContributors(),
            key,
            sig,
            params,
            reserved,
            msg.sender,
            manualFinalize,
            minContribution
        ));
        deployedContracts[result] = true;
        emit NewServiceNodeContributionContract(result, params.serviceNodePubkey, msg.sender);
        return result;
    }

    /// @notice Set the minimum contribution, only callable by owner
    function setMinContribution(uint256 newMinContribution) public onlyOwner {
        if (newMinContribution == 0)
            revert PositiveNumberRequirement();
        minContribution = newMinContribution;
    }

    /// @notice Pause to prevent new multi-contrib contracts being deployed
    function pause() public onlyOwner {
        _pause();
    }

    /// @notice Unpause allows new multi-contrib contracts to be deployed
    function unpause() public onlyOwner {
        _unpause();
    }

    /// @notice Check if the `contractAddress` was deployed by this factory
    function owns(address contractAddress) external view returns (bool) {
        return deployedContracts[contractAddress];
    }
}
