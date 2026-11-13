// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "../interfaces/ITokenSwap.sol";

/// @dev A fixed-rate swap like the one legacy SESH liquidation penalties go through.  It pays
/// `tokenB` from its own balance.
contract MockTokenSwap is ITokenSwap {
    using SafeERC20 for IERC20;

    IERC20 public immutable tokenA;
    IERC20 public immutable tokenB;
    uint256 public immutable rateNumerator;
    uint256 public immutable rateDenominator;

    constructor(IERC20 tokenA_, IERC20 tokenB_, uint256 rateNumerator_, uint256 rateDenominator_) {
        tokenA          = tokenA_;
        tokenB          = tokenB_;
        rateNumerator   = rateNumerator_;
        rateDenominator = rateDenominator_;
    }

    function previewRedeem(uint256 amountA) public view returns (uint256) {
        return Math.mulDiv(amountA, rateNumerator, rateDenominator);
    }

    function redeemTo(uint256 amountA, address to) external returns (uint256 amountB) {
        require(amountA > 0);
        amountB = previewRedeem(amountA);
        tokenA.safeTransferFrom(msg.sender, address(this), amountA);
        tokenB.safeTransfer(to, amountB);
    }
}
