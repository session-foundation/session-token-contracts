// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IRewardRatePool {
    function payoutReleased() external;
    function deposit(IERC20 token, uint256 amount) external;
    function currencies() external view returns (IERC20[] memory);
}
