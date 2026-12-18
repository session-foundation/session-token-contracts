// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import "./interfaces/IRewardRatePool.sol";

/**
 * @title Reward Rate Pool Contract
 * @dev Implements reward distribution based on a simple annual payout rate per currency.
 */
contract RewardRatePool is Initializable, Ownable2StepUpgradeable, IRewardRatePool {
    using SafeERC20 for IERC20;

    uint256 public constant VERSION = 2;

    // solhint-disable-next-line var-name-mixedcase
    IERC20 public SESH;

    address public beneficiary;
    // SESH payout state before v2, which keeps it per currency in `currencyInfo`
    /// @custom:oz-renamed-from totalPaidOut
    uint256 private _v1TotalPaidOut;
    /// @custom:oz-renamed-from lastPaidOutTime
    uint256 private _v1LastPaidOutTime;
    // The simple annual payout rate SESH started with.  This 15.1% value is chosen so
    // that, with daily payouts computed at this simple rate, the total (compounded) payout over a
    // year will equal 14% of the amount that was in the pool at the beginning of the year.
    //
    // To elaborate where this comes from, with daily payout r (=R/365, that is, the annual payout
    // divided by 365 days per year), with starting balance P, the payout on day 1 equals:
    //     rP
    // leaving P-rP = (1-r)P in the pool, and so the day 2 payout equals:
    //     r(1-r)P
    // leaving (1-r)P - r(1-r)P = (1-r)(1-r)P = (1-r)^2 P in the pool.  And so on, so that
    // after 365 days there will be (1-r)^365 P left in the pool.
    //
    // To hit a target of 14% over a year, then, we want to find r to solve:
    //     (1-r)^{365} P = (1-.14) P
    // i.e.
    //     (1-r)^{365} = 0.86
    // and then we multiply the `r` solution by 365 to get the simple annual rate with daily
    // payouts.  Rounded to the nearest 10th of a percent, that value equals 0.151, i.e. 15.1%.
    //
    // There is, of course, some slight imprecision here from the rounding and because the precise
    // payout frequency depends on the times between calling this smart contract, but the errors are
    // expected to be small, keeping this close to the 14% target.
    uint64 public constant ANNUAL_SIMPLE_PAYOUT_RATE = 151; // 15.1% in tenths of a percent
    uint64 public constant BASIS_POINTS = 1000; // Basis points for percentage calculation
    // The highest payout rate a currency can have (about 78% of the balance a year), a guard against
    // a mistyped rate.
    uint64 public constant MAX_PAYOUT_RATE = 1500;
    uint256 public constant MAX_CURRENCIES = 16;

    struct Currency {
        uint256 rate; // Simple annual payout rate in tenths of a percent
        uint256 totalPaidOut;
        uint256 lastPaidOutTime;
    }

    // A currency's current 2-minute block reward
    struct CurrencyRate {
        IERC20  token;
        uint256 perBlock;
    }

    IERC20[] private _currencies;
    mapping(IERC20 token => Currency) public currencyInfo;

    /// @notice Locks the initialisers of the implementation contract itself, so that only a proxy
    /// that uses it can be initialised.  Without this, anyone could initialise the bare
    /// implementation and become its owner.
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @dev Sets the initial beneficiary and SESH token address.
     * @param _beneficiary Address that will receive the payouts.
     * @param _sesh Address of the SESH ERC20 token contract.
     */
    function initialize(address _beneficiary, address _sesh) public initializer {
        beneficiary = _beneficiary;
        SESH = IERC20(_sesh);
        _addCurrency(SESH, ANNUAL_SIMPLE_PAYOUT_RATE);
        __Ownable_init(msg.sender);
    }

    /**
     * @dev Moves the SESH payout state into `currencyInfo`.  Only runs inside
     * `ProxyAdmin.upgradeAndCall`.
     */
    function initializeV2() external reinitializer(2) {
        if (msg.sender != ERC1967Utils.getAdmin()) revert InvalidInitialization();
        _addCurrency(SESH, ANNUAL_SIMPLE_PAYOUT_RATE);
        currencyInfo[SESH].totalPaidOut = _v1TotalPaidOut;
        currencyInfo[SESH].lastPaidOutTime = _v1LastPaidOutTime;
    }

    // EVENTS
    event FundsReleased(IERC20 indexed token, uint256 amount);
    event BeneficiaryUpdated(address newBeneficiary);
    event CurrencyAdded(IERC20 indexed token, uint256 rate);
    event PayoutRateUpdated(IERC20 indexed token, uint256 rate);

    // ERRORS
    error BeneficiaryAlreadySet();
    error CurrencyAlreadyAdded(IERC20 token);
    error PayoutRateTooHigh(uint256 rate);
    error TooManyCurrencies();
    error UnknownCurrency(IERC20 token);

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                  State-changing functions                //
    //                                                          //
    //////////////////////////////////////////////////////////////

    /**
     * @dev Calculates and releases the due payout of every currency to the beneficiary.
     * Updates the totals paid out and the last payout times.
     */
    function payoutReleased() public {
        for (uint256 i = 0; i < _currencies.length; ) {
            IERC20 token = _currencies[i];
            Currency storage currency = currencyInfo[token];
            uint256 released = _releasable(token, currency);
            currency.totalPaidOut += released;
            currency.lastPaidOutTime = block.timestamp;
            if (released > 0) {
                emit FundsReleased(token, released);
                token.safeTransfer(beneficiary, released);
            }
            unchecked { i += 1; }
        }
    }

    /**
     * @dev Releases the due payouts, then adds tokens of a currency from the caller, so that the
     * deposit earns none of the payout so far.
     * @param token The currency.
     * @param amount The amount of tokens to add.
     */
    function deposit(IERC20 token, uint256 amount) external {
        _listed(token);
        payoutReleased();
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Adds a currency paid out at `rate` (see `Currency`), only callable by owner
    function addCurrency(IERC20 token, uint256 rate) external onlyOwner {
        payoutReleased();
        _addCurrency(token, rate);
    }

    /// @notice Changes a currency's payout rate (see `Currency`), only callable by owner.  Releases
    /// what is due at the old rate first.  A rate of 0 stops the currency's payouts.
    function setPayoutRate(IERC20 token, uint256 rate) external onlyOwner {
        Currency storage currency = _listed(token);
        payoutReleased();
        _setRate(currency, rate);
        emit PayoutRateUpdated(token, rate);
    }

    /// @notice Setter function for beneficiary, only callable by owner, and only while it is unset
    /// (on a fresh deployment) so that pool funds can never be redirected
    /// @param newBeneficiary the address the beneficiary is being changed to
    function setBeneficiary(address newBeneficiary) public onlyOwner {
        if (beneficiary != address(0)) revert BeneficiaryAlreadySet();
        beneficiary = newBeneficiary;
        emit BeneficiaryUpdated(newBeneficiary);
    }

    function _addCurrency(IERC20 token, uint256 rate) private {
        Currency storage currency = currencyInfo[token];
        if (currency.lastPaidOutTime != 0) revert CurrencyAlreadyAdded(token);
        _setRate(currency, rate);
        if (_currencies.length >= MAX_CURRENCIES) revert TooManyCurrencies();
        _currencies.push(token);
        currency.lastPaidOutTime = block.timestamp;
        emit CurrencyAdded(token, rate);
    }

    function _setRate(Currency storage currency, uint256 rate) private {
        if (rate > MAX_PAYOUT_RATE) revert PayoutRateTooHigh(rate);
        currency.rate = rate;
    }

    /// @dev A listed currency (one is listed from when it is added, which sets `lastPaidOutTime`)
    function _listed(IERC20 token) private view returns (Currency storage currency) {
        currency = currencyInfo[token];
        if (currency.lastPaidOutTime == 0) revert UnknownCurrency(token);
    }

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                Non-state-changing functions              //
    //                                                          //
    //////////////////////////////////////////////////////////////

    /// @notice The currencies this pool pays out, in the order they were added
    function currencies() external view returns (IERC20[] memory) {
        return _currencies;
    }

    /// @notice The current 2-minute block reward of every currency, which oxend reads
    function rewardRates() external view returns (CurrencyRate[] memory rates) {
        rates = new CurrencyRate[](_currencies.length);
        for (uint256 i = 0; i < _currencies.length; ) {
            rates[i] = CurrencyRate(_currencies[i], rewardRate(_currencies[i]));
            unchecked { i += 1; }
        }
    }

    /**
     * @dev Returns the current 2-minute block reward of SESH, which oxend read before `rewardRates`.
     * @return The calculated block reward.
     */
    function rewardRate() external view returns (uint256) {
        return rewardRate(SESH);
    }

    /**
     * @dev Returns the current 2-minute block reward of a currency.
     * @return The calculated block reward.
     */
    function rewardRate(IERC20 token) public view returns (uint256) {
        Currency storage currency = currencyInfo[token];
        uint256 unreleased = token.balanceOf(address(this)) - _releasable(token, currency);
        return calculatePayoutAmount(unreleased, 2 minutes, currency.rate);
    }

    /**
     * @dev Calculates the amount of a currency released up to the current time.
     * @return The calculated amount released.
     */
    function calculateReleasedAmount(IERC20 token) public view returns (uint256) {
        Currency storage currency = currencyInfo[token];
        return currency.totalPaidOut + _releasable(token, currency);
    }

    function _releasable(IERC20 token, Currency storage currency) private view returns (uint256) {
        uint256 balance = token.balanceOf(address(this));
        uint256 released = calculatePayoutAmount(balance, block.timestamp - currency.lastPaidOutTime, currency.rate);
        return released < balance ? released : balance;
    }

    /**
     * @dev Calculates payout amount for a given balance, time period and rate.
     * @param balance The principal balance to calculate payout from.
     * @param timeElapsed The time period over which to calculate payout.
     * @param rate The simple annual payout rate in tenths of a percent.
     * @return The calculated payout amount.
     */
    function calculatePayoutAmount(uint256 balance, uint256 timeElapsed, uint256 rate) public pure returns (uint256) {
        return (balance * rate * timeElapsed) / (BASIS_POINTS * 365 days);
    }
}
