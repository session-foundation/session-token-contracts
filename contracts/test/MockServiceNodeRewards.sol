// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../interfaces/IServiceNodeRewards.sol";

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "../libraries/Pairing.sol";

/// @title Mock Service Node Rewards Contract for Testing
//contract MockServiceNodeRewards is Ownable, IServiceNodeRewards {
contract MockServiceNodeRewards is Ownable {
    using SafeERC20 for IERC20;

    IERC20 public immutable designatedToken;

    uint64 public nextServiceNodeID = 1;
    uint256 public totalNodes = 0;
    uint256 public constant blsNonSignerThreshold = 0;
    uint256 private constant _maxContributors = 10;
    uint256 public immutable stakingRequirement;

    mapping(uint64 => IServiceNodeRewards.ServiceNode) _serviceNodes;
    mapping(address => IServiceNodeRewards.Recipient) public recipients;

    event ServiceNodeExitRequest(uint64 indexed serviceNodeID);

    constructor(address _token, uint256 _stakingRequirement) Ownable(msg.sender) {
        designatedToken = IERC20(_token);
        stakingRequirement = _stakingRequirement;
    }

    function maxContributors() public pure returns (uint256) {
        return _maxContributors;
    }

    // SESH only: no FOLD, so contribution contracts take any node
    function foldToken() external pure returns (IERC20) {
        return IERC20(address(0));
    }

    function validateProofOfPossession(
        BN256G1.G1Point memory blsPubkey,
        IServiceNodeRewards.BLSSignatureParams calldata blsSignature,
        address caller,
        uint256 serviceNodePubkey
    ) external {
    }

    function validateProofOfPossession(
        bytes32[3] calldata blsPubkey,
        bytes32[6] calldata blsSignature,
        address caller,
        uint256 serviceNodePubkey
    ) external view {
    }

    function addBLSPublicKey(
        BN256G1.G1Point calldata pubkey,
        IServiceNodeRewards.BLSSignatureParams calldata,
        IServiceNodeRewards.ServiceNodeParams calldata,
        IServiceNodeRewards.Contributor[] calldata contributors
    ) public {
        _serviceNodes[nextServiceNodeID].blsPubkey = pubkey;
        addServiceNode(contributors);
    }

    function addBLSPublicKeySESH(
        bytes32[3] calldata,
        bytes32[6] calldata,
        IServiceNodeRewards.ServiceNodeParams calldata,
        IServiceNodeRewards.Contributor[] calldata contributors
    ) public {
        addServiceNode(contributors);
    }

    function addServiceNode(IServiceNodeRewards.Contributor[] calldata contributors) private {
        _serviceNodes[nextServiceNodeID].operator = msg.sender;
        _serviceNodes[nextServiceNodeID].deposit = stakingRequirement;

        // Initialize the contributors array for the service node
        uint256 contributorsLength = contributors.length;
        require(contributorsLength <= maxContributors(), "Exceeds maximum contributors");

        for (uint256 i = 0; i < contributorsLength; i++) {
            _serviceNodes[nextServiceNodeID].contributors.push(contributors[i]);
        }
        if (contributorsLength == 0) {
            _serviceNodes[nextServiceNodeID].contributors.push(
                IServiceNodeRewards.Contributor(IServiceNodeRewards.Staker(msg.sender, msg.sender), stakingRequirement)
            );
        }

        nextServiceNodeID++;
        totalNodes++;
        designatedToken.safeTransferFrom(msg.sender, address(this), stakingRequirement);
    }

    function exitBLSPublicKeyWithSignature(
        uint64 serviceNodeID,
        uint256,
        uint256,
        uint256,
        uint256,
        uint256,
        uint256,
        uint64[] memory
    ) external {
        recipients[_serviceNodes[serviceNodeID].operator].rewards += _serviceNodes[serviceNodeID].deposit;
        delete _serviceNodes[serviceNodeID];
        totalNodes--;
    }

    function claimRewards() public {
        recipients[msg.sender].rewards += 50;
        uint256 amount = recipients[msg.sender].rewards - recipients[msg.sender].claimed;
        require(amount > 0, "No rewards to claim");
        recipients[msg.sender].claimed += amount;
        SafeERC20.safeTransfer(designatedToken, msg.sender, amount);
    }

    function claimRewards(uint256 _amount) external {
        recipients[msg.sender].rewards += _amount;
        uint256 amount = recipients[msg.sender].rewards - recipients[msg.sender].claimed;
        require(amount > 0, "No rewards to claim");
        recipients[msg.sender].claimed += amount;
        SafeERC20.safeTransfer(designatedToken, msg.sender, amount);
    }

    function initiateExitBLSPublicKey(uint64 serviceNodeID) external {
        emit ServiceNodeExitRequest(serviceNodeID);
    }

    function serviceNodes(uint64 serviceNodeID) external view returns (IServiceNodeRewards.ServiceNode memory) {
        return _serviceNodes[serviceNodeID];
    }
}
