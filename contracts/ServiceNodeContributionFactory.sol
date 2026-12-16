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

    // Events
    /// @notice A multi-contrib contract was created.  `token` is the token
    /// that it stakes: the rewards contract's SESH, or its `foldToken` for a
    /// contract created with `deployFOLD` or `deployForFOLD`.  `admin`
    /// is the account that created it and configures it, and `operator` the
    /// account that runs the node; they are the same for a contract created
    /// with `deploySESH` or `deployFOLD`.
    event NewServiceNodeContributionContractV2(
        address indexed contributorContract,
        address token,
        uint256 serviceNodePubkey,
        address indexed operator,
        address indexed admin
    );

    // Errors
    /// @notice `deployForSESH` or `deployForFOLD` was given the zero address as the operator.
    error OperatorIsZeroAddress();

    /// @notice Locks the initialisers of the implementation contract itself, so that only a proxy
    /// that uses it can be initialised.  Without this, anyone could initialise the bare
    /// implementation and become its owner.
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address _stakingRewardsContract) public initializer {
        stakingRewardsContract = IServiceNodeRewards(_stakingRewardsContract);
        __Ownable_init(msg.sender);
        __Pausable_init();
    }

    /// @notice Create a new multi-contrib contract, tracked by this factory,
    /// whose operator and admin are both the caller, for a node staked in SESH.
    /// This is `deployForSESH` with the caller as the operator.
    /// @return result The address of the new multi-contrib contract
    function deploySESH(bytes32[3] calldata key,
                        bytes32[6] calldata sig,
                        IServiceNodeRewards.ServiceNodeParams calldata params,
                        IServiceNodeRewards.ReservedContributor[] calldata reserved,
                        bool manualFinalize
    ) external returns (address result) {
        result = _deploy(msg.sender, key, sig, params, reserved, manualFinalize, false);
    }

    /// @notice As `deploySESH`, for a node staked in the rewards contract's `foldToken`.
    function deployFOLD(bytes32[3] calldata key,
                        bytes32[6] calldata sig,
                        IServiceNodeRewards.ServiceNodeParams calldata params,
                        IServiceNodeRewards.ReservedContributor[] calldata reserved,
                        bool manualFinalize
    ) external returns (address result) {
        result = _deploy(msg.sender, key, sig, params, reserved, manualFinalize, true);
    }

    /// @notice Create a new multi-contrib contract, tracked by this factory,
    /// whose operator is `operator` and whose admin is the caller, for a node
    /// staked in SESH.  Anyone may call this, naming any operator: the operator
    /// still has to make the first contribution itself, and can always withdraw
    /// before finalisation.
    /// This lets the controller of a token vesting contract create a contract
    /// that the vesting contract operates, which it cannot do itself.
    ///
    /// The contract holds a BLS12-381 key and proof of possession, which must
    /// name `operator`, so this reverts until the rewards contract has switched
    /// to BLS12-381 signatures.
    /// @return result The address of the new multi-contrib contract
    function deployForSESH(address operator,
                           bytes32[3] calldata key,
                           bytes32[6] calldata sig,
                           IServiceNodeRewards.ServiceNodeParams calldata params,
                           IServiceNodeRewards.ReservedContributor[] calldata reserved,
                           bool manualFinalize
    ) external returns (address result) {
        result = _deploy(operator, key, sig, params, reserved, manualFinalize, false);
    }

    /// @notice As `deployForSESH`, for a node staked in the rewards contract's `foldToken`.
    function deployForFOLD(address operator,
                           bytes32[3] calldata key,
                           bytes32[6] calldata sig,
                           IServiceNodeRewards.ServiceNodeParams calldata params,
                           IServiceNodeRewards.ReservedContributor[] calldata reserved,
                           bool manualFinalize
    ) external returns (address result) {
        result = _deploy(operator, key, sig, params, reserved, manualFinalize, true);
    }

    function _deploy(address operator,
                     bytes32[3] memory key,
                     bytes32[6] memory sig,
                     IServiceNodeRewards.ServiceNodeParams memory params,
                     IServiceNodeRewards.ReservedContributor[] memory reserved,
                     bool manualFinalize,
                     bool inFold
    ) private whenNotPaused returns (address result) {
        if (operator == address(0))
            revert OperatorIsZeroAddress();

        result = address(ServiceNodeContributionDeployer.deploy(
            address(stakingRewardsContract),
            stakingRewardsContract.maxContributors(),
            key,
            sig,
            params,
            reserved,
            operator,
            msg.sender,
            manualFinalize,
            inFold
        ));
        deployedContracts[result] = true;
        emit NewServiceNodeContributionContractV2(result, address(ServiceNodeContribution(result).TOKEN()),
                                                  params.serviceNodePubkey, operator, msg.sender);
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
