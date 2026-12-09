// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../ServiceNodeRewards.sol";

contract TestnetServiceNodeRewards is ServiceNodeRewards {
    // NOTE: Admin function to exit node by ID for stagenet debugging
    function requestExitNodeBySNID(uint64[] calldata ids) external onlyOwner {
        uint256 idsLength = ids.length;
        for (uint256 i = 0; i < idsLength; ) {
            uint64 serviceNodeID = ids[i];
            address operator     = _serviceNodes[serviceNodeID].operator;
            require(operator != address(0));
            _initiateExitBLSPublicKey(serviceNodeID, operator);
            unchecked { i += 1; }
        }
    }

    function exitNodeBySNID(uint64[] calldata ids) external onlyOwner {
        uint256 idsLength = ids.length;
        for (uint256 i = 0; i < idsLength; ) {
            uint64 serviceNodeID   = ids[i];
            ServiceNode storage sn = _serviceNodes[serviceNodeID];
            require(sn.operator != address(0));
            _exitBLSPublicKey(serviceNodeID, sn.deposit, false);
            unchecked { i += 1; }
        }
    }
}
