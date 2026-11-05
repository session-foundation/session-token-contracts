// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

interface IRewardRatePool {
    function payoutReleased() external;
    function deposit(uint256 amount) external;
}
