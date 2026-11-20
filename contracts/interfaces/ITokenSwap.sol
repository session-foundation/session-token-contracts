// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

/// @notice A one-way swap of one token for another at a fixed rate, rounded down.
interface ITokenSwap {
    /// @notice What `redeemTo(amountA, ...)` would send.
    function previewRedeem(uint256 amountA) external view returns (uint256 amountB);

    /// @notice Takes `amountA` of the first token from the caller and sends `amountB` of the second to `to`.
    function redeemTo(uint256 amountA, address to) external returns (uint256 amountB);
}
