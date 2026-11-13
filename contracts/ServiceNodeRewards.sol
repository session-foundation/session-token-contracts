// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "./interfaces/IServiceNodeRewards.sol";
import "./interfaces/IRewardRatePool.sol";
import "./interfaces/ITokenSwap.sol";

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import "./libraries/Pairing.sol";

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

/// @title Service Node Rewards Contract
/// @notice This contract manages the rewards and public keys for service nodes.
/// Stakes are in `designatedToken` (SESH) or, once it is set, `newToken`.  Rewards are paid in every
/// token the pool pays out.
contract ServiceNodeRewards is Initializable, Ownable2StepUpgradeable, PausableUpgradeable, IServiceNodeRewards {

    uint256 public constant VERSION = 2;

    using SafeERC20 for IERC20;

    bool public isStarted;

    IERC20 public designatedToken;
    IRewardRatePool public foundationPool;

    uint64 public constant LIST_SENTINEL = 0;
    uint256 public constant MAX_SERVICE_NODE_EXIT_WAIT_TIME = 30 days;
    uint256 public constant MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND = 20;
    uint256 public constant MIN_TIME_BEFORE_REPEATED_LEAVE_REQUEST = 1 hours;
    // A small contributor is one who contributes less than 1/DIVISOR of the total; such a
    // contributor may not initiate a leave request within the initial LEAVE_DELAY:
    uint256 public constant SMALL_CONTRIBUTOR_LEAVE_DELAY = 30 days;
    uint256 public constant SMALL_CONTRIBUTOR_DIVISOR = 4;
    uint16  public constant MAX_FEE = 10000;
    // Claims call the pool's `payoutReleased` at most this often
    uint256 public constant POOL_RELEASE_INTERVAL = 12 hours;
    string  private constant REWARDS_TAG = "BLS_SIG_TRYANDINCREMENT_REWARDS";

    uint64 public nextServiceNodeID;
    uint256 public totalNodes;
    uint256 public blsNonSignerThreshold;
    uint256 public blsNonSignerThresholdMax;
    uint256 public signatureExpiry;

    bytes32 public proofOfPossessionTag;
    bytes32 public rewardTag;
    bytes32 public exitTag;
    bytes32 public liquidateTag;
    bytes32 public hashToG2Tag;

    uint256 public stakingRequirement;
    uint256 public maxContributors;
    uint256 public liquidatorRewardRatio;
    uint256 public poolShareOfLiquidationRatio;
    uint256 public recipientRatio;

    /// @notice Constructor for the Service Node Rewards Contract
    ///
    /// @param token_ The token used for rewards
    /// @param foundationPool_ The foundation pool for the token
    /// @param stakingRequirement_ The staking requirement for service nodes
    /// @param liquidatorRewardRatio_ The reward ratio for liquidators
    /// @param poolShareOfLiquidationRatio_ The pool share ratio during liquidation
    /// @param recipientRatio_ The recipient ratio for rewards
    function initialize(
        address token_,
        address foundationPool_,
        uint256 stakingRequirement_,
        uint256 maxContributors_,
        uint256 liquidatorRewardRatio_,
        uint256 poolShareOfLiquidationRatio_,
        uint256 recipientRatio_
    ) public initializer {
        if (recipientRatio_ < 1) revert PositiveNumberRequirement();
        if ((liquidatorRewardRatio_ + poolShareOfLiquidationRatio_) * 3 > recipientRatio_)
            revert LiquidatorPenaltyTooHigh();
        isStarted                   = false;
        totalNodes                  = 0;
        blsNonSignerThreshold       = 0;
        blsNonSignerThresholdMax    = 4000;
        proofOfPossessionTag        = buildTag("BLS_SIG_TRYANDINCREMENT_POP");
        rewardTag                   = buildTag("BLS_SIG_TRYANDINCREMENT_REWARD");
        exitTag                     = buildTag("BLS_SIG_TRYANDINCREMENT_EXIT");
        liquidateTag                = buildTag("BLS_SIG_TRYANDINCREMENT_LIQUIDATE");
        hashToG2Tag                 = buildTag("BLS_SIG_HASH_TO_FIELD_TAG");
        signatureExpiry             = 10 minutes;
        rewardsTag                  = buildTag(REWARDS_TAG);

        claimLimits[IERC20(token_)].limit = 1_000_000 * 1e9;
        claimCycle                  = 12 hours;

        designatedToken             = IERC20(token_);
        foundationPool              = IRewardRatePool(foundationPool_);
        stakingRequirement          = stakingRequirement_;
        maxContributors             = maxContributors_;
        liquidatorRewardRatio       = liquidatorRewardRatio_;
        poolShareOfLiquidationRatio = poolShareOfLiquidationRatio_;
        recipientRatio              = recipientRatio_;
        nextServiceNodeID           = LIST_SENTINEL + 1;

        // Doubly-linked list with sentinel that points to itself.
        //
        // +-<prev- [Sentinel] -next->-+
        // |                           |
        // +----------------------------

        _serviceNodes[LIST_SENTINEL].prev = LIST_SENTINEL;
        _serviceNodes[LIST_SENTINEL].next = LIST_SENTINEL;
        __Ownable_init(msg.sender);
        __Pausable_init();
    }

    /// @notice Adds `newToken_`, which new nodes stake, next to SESH.  Existing stakes and balances
    /// stay in SESH.  Only runs inside `ProxyAdmin.upgradeAndCall`.
    ///
    /// @param newToken_ The token new nodes stake
    /// @param newTokenStakingRequirement_ The staking requirement in `newToken_`
    /// @param newTokenClaimThreshold_ The most `newToken_` that can be claimed per `claimCycle`
    /// @param grandfatherCutoff_ Nodes registered before this time may keep re-staking SESH
    function initializeV2(
        IERC20 newToken_,
        uint256 newTokenStakingRequirement_,
        uint256 newTokenClaimThreshold_,
        uint256 grandfatherCutoff_
    ) external reinitializer(2) {
        if (msg.sender != ERC1967Utils.getAdmin())
            revert InvalidInitialization();
        newToken                     = newToken_;
        newTokenStakingRequirement   = newTokenStakingRequirement_;
        claimLimits[newToken_].limit = newTokenClaimThreshold_;
        rewardsTag                   = buildTag(REWARDS_TAG);
        grandfatherCutoff            = grandfatherCutoff_;
        grandfatherWindow            = 21 days;

        // NOTE: Only a proxy first deployed as v1 has a SESH claim limit and claims there to carry over
        if (_v1ClaimThreshold != 0)
            claimLimits[designatedToken] = ClaimLimit(_v1ClaimThreshold, _v1CurrentClaimCycle, _v1CurrentClaimTotal);

        // NOTE: Every node registered so far is staked in SESH
        uint256 staked = 0;
        for (uint64 id = _serviceNodes[LIST_SENTINEL].next; id != LIST_SENTINEL; id = _serviceNodes[id].next)
            staked += _serviceNodes[id].deposit;
        totalStaked[designatedToken] = staked;
    }

    mapping(uint64 => ServiceNode) internal _serviceNodes;
    mapping(address => Recipient) public recipients;
    // Maps a bls public key (G1Point) to a serviceNodeID
    mapping(bytes blsPubkey => uint64 serviceNodeID) public serviceNodeIDs;

    BN256G1.G1Point private _aggregatePubkey;
    uint256         public lastHeightPubkeyWasAggregated;
    uint256         public numPubkeyAggregationsForHeight;

    // MODIFIERS
    modifier whenStarted() {
        if (!isStarted) {
            revert ContractNotStarted();
        }
        _;
    }

    modifier hasEnoughSigners(uint256 numberOfNonSigningServiceNodes) {
        if (numberOfNonSigningServiceNodes > blsNonSignerThreshold) {
            revert InsufficientBLSSignatures(
                totalNodes - numberOfNonSigningServiceNodes,
                totalNodes - blsNonSignerThreshold
            );
        }
        _;
    }

    // The SESH claim limit and claims before v2, which keeps them per token in `claimLimits`
    /// @custom:oz-renamed-from claimThreshold
    uint256 private _v1ClaimThreshold;

    // The amount of rewards that can be claimed is capped for a given period
    // represented by the `claimCycle` which is represented in seconds. When the
    // total cumulative claims of a token for the given period reach its limit
    // in `claimLimits`, no further claims can be made until the next cycle.
    uint256 public claimCycle;

    /// @custom:oz-renamed-from currentClaimTotal
    uint256 private _v1CurrentClaimTotal;
    /// @custom:oz-renamed-from currentClaimCycle
    uint256 private _v1CurrentClaimCycle;

    // Tracks the node ID that is associated with the Ed25519 public key
    mapping(uint256 ed25519Pubkey => uint64 serviceNodeID) public ed25519ToServiceNodeID;

    // The token new nodes stake, and its staking requirement.  Nodes registered before it was set
    // stay staked in SESH.
    IERC20  public newToken;
    uint256 public newTokenStakingRequirement;
    mapping(uint64 serviceNodeID => bool) public stakedInNewToken;

    // The tokens held for active stakes, which claims can't pay out
    mapping(IERC20 token => uint256 amount) public totalStaked;

    // Rewards balances in tokens other than SESH, whose balances are in `recipients`
    mapping(address recipient => mapping(IERC20 token => Recipient)) private _tokenRecipients;

    struct ClaimLimit {
        uint256 limit;   // The most that can be claimed per `claimCycle`
        uint256 cycle;   // The cycle `claimed` counts
        uint256 claimed;
    }
    mapping(IERC20 token => ClaimLimit) public claimLimits;

    bytes32 public rewardsTag;

    // When a claim last called the pool's `payoutReleased`
    uint256 public lastPoolReleaseTrigger;

    // Once `newToken` is set, only grandfathered nodes stake SESH: nodes registered before
    // `grandfatherCutoff`, which may re-register within `grandfatherWindow` of leaving with the same
    // operator beneficiary.
    uint256 public grandfatherCutoff;
    uint256 public grandfatherWindow;
    struct Grandfathered {
        address beneficiary;
        uint64  expiry;  // `STAKED` while the node is staked
    }
    uint64 private constant STAKED = type(uint64).max;
    struct GrandfatheredSeed {
        uint256       ed25519Pubkey;
        Grandfathered entry;
    }
    mapping(uint256 ed25519Pubkey => Grandfathered) public grandfathered;

    // Turns a legacy SESH node's liquidation penalty into `newToken`
    ITokenSwap public seshSwap;

    // EVENTS
    event NewSeededServiceNode(uint64 indexed serviceNodeID, BN256G1.G1Point blsPubkey, uint256 ed25519Pubkey);
    event NewServiceNodeV2(
        uint64 indexed serviceNodeID,
        address initiator,
        BN256G1.G1Point pubkey,
        ServiceNodeParams serviceNode,
        Contributor[] contributors
    );
    // A node staked in `newToken`
    event NewServiceNodeV3(
        uint64 indexed serviceNodeID,
        address initiator,
        BN256G1.G1Point pubkey,
        ServiceNodeParams serviceNode,
        Contributor[] contributors
    );
    event RewardsBalanceUpdated(address indexed recipientAddress, IERC20 indexed token, uint256 amount, uint256 previousBalance);
    event RewardsClaimed(address indexed recipientAddress, IERC20 indexed token, uint256 amount);
    event BLSNonSignerThresholdMaxUpdated(uint256 newMax);
    event ClaimThresholdUpdated(IERC20 indexed token, uint256 newThreshold);
    event ClaimCycleUpdated(uint256 newValue);
    event LiquidationRatiosUpdated(uint256 liquidatorRatio, uint256 poolRatio, uint256 recipientRatio);
    event ServiceNodeLiquidated(uint64 indexed serviceNodeID, address initiator, BN256G1.G1Point pubkey);
    event ServiceNodeExit(
        uint64 indexed serviceNodeID,
        address initiator,
        uint256 returnedAmount,
        BN256G1.G1Point pubkey
    );
    event ServiceNodeExitRequest(uint64 indexed serviceNodeID, address initiator, BN256G1.G1Point pubkey);
    event StakingRequirementUpdated(uint256 newRequirement);
    event NewTokenStakingRequirementUpdated(uint256 newRequirement);
    event SignatureExpiryUpdated(uint256 newExpiry);
    event GrandfatherWindowUpdated(uint256 newWindow);
    event SeshSwapUpdated(ITokenSwap swap);

    // ERRORS
    error BLSPubkeyAlreadyExists(uint64 serviceNodeID);
    error BLSPubkeyDoesNotExist(BN256G1.G1Point pubkey);
    error BLSPubkeyDoesNotMatch(uint64 serviceNodeID, BN256G1.G1Point pubkey);

    // @notice The Ed25519 public key to register as a node is already being
    // used in a pre-existing node in the contract.
    //
    // @param serviceNodeID The node that has already paired with the Ed25519
    // public key.
    error Ed25519PubkeyAlreadyExists(uint64 serviceNodeID);
    error CallerNotContributor(uint64 serviceNodeID, address caller);
    error ClaimThresholdExceeded();
    error ContractAlreadyStarted();
    error ContractNotStarted();
    error ContributionTotalMismatch(uint256 required, uint256 provided);
    error InsufficientOperatorContribution(uint256 operatorStake);
    error DeleteSentinelNodeNotAllowed();
    error InsufficientBLSSignatures(uint256 numSigners, uint256 requiredSigners);
    error InsufficientContributors();
    error InsufficientNodes();
    error InvalidBLSSignature(BN256G1.G1Point aggPubkey);
    error InvalidBLSProofOfPossession();
    error ExitTooEarly(uint64 serviceNodeID, uint256 addedTimestamp, uint256 currenttime);

    /// @param endTimestamp Timestamp that must be met to permit a leave request
    /// @param currTimestamp Timestamp of the current block
    error LeaveRequestTooEarly(uint64 serviceNodeID, uint256 endTimestamp, uint256 currTimestamp);
    error LeaveRequestNotInitiatedYet(uint64 serviceNodeID);

    error LiquidatorPenaltyTooHigh();
    error MaxContributorsExceeded();
    error MaxClaimExceeded();
    error MaxPubkeyAggregationsExceeded();
    error NullBLSPubkey();
    error NullEd25519Pubkey();
    error NullAddress();
    error PositiveNumberRequirement();
    error RecipientAddressDoesNotMatch(address expectedRecipient, address providedRecipient, uint256 serviceNodeID);
    error RecipientRewardsTooLow();
    error ServiceNodeDoesntExist(uint64 serviceNodeID);
    error SignatureExpired(uint64 serviceNodeID, uint256 timestamp, uint256 currenttime);
    error SmallContributorLeaveTooEarly(uint64 serviceNodeID, address contributor);
    error ZeroContribution(uint256 index);
    error FeeTooHigh(uint16 fee);
    error NotGrandfathered(uint256 ed25519Pubkey);
    error InvalidRewardsList();
    error InsufficientRewardFunds();

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                  State-changing functions                //
    //                                                          //
    //////////////////////////////////////////////////////////////

    /// CLAIMING REWARDS
    /// This section contains all the functions necessary for a user to receive
    /// tokens from the service node network as follows. The user will:
    ///
    /// 1) Go to service node network and request they sign an amount that they
    ///    are allowed to claim. Each node will individually sign the user's
    ///    details into an aggregate signature.
    /// 2) Call `updateRewardsBalances` (or `updateRewardsBalance` for SESH alone)
    ///    with their details and the produced signature. This signature is
    ///    verified and the user's rewards balances are updated.
    /// 3) Call `claimRewards` which will pay out the unclaimed rewards to the
    ///    user.

    /// @notice Updates the rewards balance for a given recipient. Calling this
    /// requires a BLS signature from the network.
    ///
    /// @param recipientAddress Address of the recipient to update.
    /// @param recipientRewards Amount of rewards the recipient is allowed to
    /// claim.
    /// @param blsSignature 128 byte BLS proof of possession signature, signed
    /// over the tag, `recipientAddress` and `recipientRewards`.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function updateRewardsBalance(
        address recipientAddress,
        uint256 recipientRewards,
        BLSSignatureParams calldata blsSignature,
        uint64[] memory ids
    ) external whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        if (recipientAddress == address(0)) {
            revert NullAddress();
        }

        if (recipients[recipientAddress].rewards >= recipientRewards) {
            revert RecipientRewardsTooLow();
        }

        _validateSignedMessage(abi.encodePacked(rewardTag, recipientAddress, recipientRewards), blsSignature, ids);
        _updateRewards(recipientAddress, designatedToken, recipientRewards);
    }

    /// @notice Updates the rewards balances of a recipient in several tokens.
    /// Calling this requires a BLS signature from the network.
    ///
    /// @param recipientAddress Address of the recipient to update.
    /// @param balances The lifetime rewards balances, as signed: per token, its
    /// address (20 bytes) and the balance (32 bytes, big-endian), in ascending
    /// token order.  None may be lower than the stored balance, and at least
    /// one must be higher.
    /// @param blsSignature 128 byte BLS signature, signed over the tag,
    /// `recipientAddress` and `balances`.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function updateRewardsBalances(
        address recipientAddress,
        bytes calldata balances,
        BLSSignatureParams calldata blsSignature,
        uint64[] memory ids
    ) external whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        if (recipientAddress == address(0))
            revert NullAddress();
        if (balances.length == 0 || balances.length % 52 != 0)
            revert InvalidRewardsList();

        bool increased = false;
        address previousToken = address(0);
        for (uint256 i = 0; i < balances.length; i += 52) {
            address token = address(bytes20(balances[i:i + 20]));
            if (token <= previousToken)
                revert InvalidRewardsList();
            previousToken = token;
            if (_updateRewards(recipientAddress, IERC20(token), uint256(bytes32(balances[i + 20:i + 52]))))
                increased = true;
        }
        if (!increased)
            revert RecipientRewardsTooLow();

        _validateSignedMessage(abi.encodePacked(rewardsTag, recipientAddress, balances), blsSignature, ids);
    }

    function _validateSignedMessage(bytes memory message, BLSSignatureParams calldata blsSignature, uint64[] memory ids) private {
        validateSignatureOrRevert(ids, blsSignature, _hashToG2(message));
    }

    function _hashToG2(bytes memory message) private view returns (BN256G2.G2Point memory) {
        return BN256G2.hashToG2(message, hashToG2Tag);
    }

    /// @dev Raises a recipient's lifetime `token` rewards to `balance`, which can't be lower than
    /// the stored balance.  Returns whether it was higher.
    function _updateRewards(address recipientAddress, IERC20 token, uint256 balance) private returns (bool) {
        Recipient storage recipient = _recipient(recipientAddress, token);
        uint256 previousBalance = recipient.rewards;
        if (balance < previousBalance)
            revert RecipientRewardsTooLow();
        if (balance == previousBalance)
            return false;
        recipient.rewards = balance;
        emit RewardsBalanceUpdated(recipientAddress, token, balance, previousBalance);
        return true;
    }

    /// @dev Bounds on what the caller can claim of `token` now: their unclaimed rewards, what is
    /// left of the cycle's claim limit (starting a new cycle when one is due), and the funds not
    /// backing stakes.
    function _claimBounds(IERC20 token) private returns (uint256 unclaimed, uint256 allowed, uint256 funds) {
        Recipient storage recipient = _recipient(msg.sender, token);
        ClaimLimit storage limit    = claimLimits[token];
        uint256 cycle = block.timestamp / claimCycle;
        if (limit.cycle != cycle) {
            limit.cycle   = cycle;
            limit.claimed = 0;
        }
        unclaimed = recipient.rewards - recipient.claimed;
        allowed   = limit.claimed < limit.limit ? limit.limit - limit.claimed : 0;
        funds     = _freeBalance(token);
    }

    function _payRewards(IERC20 token, uint256 amount) private {
        claimLimits[token].claimed += amount;
        _recipient(msg.sender, token).claimed += amount;
        emit RewardsClaimed(msg.sender, token, amount);
        SafeERC20.safeTransfer(token, msg.sender, amount);
    }

    function _claimAvailable(IERC20 token) private {
        (uint256 unclaimed, uint256 allowed, uint256 funds) = _claimBounds(token);
        uint256 amount = Math.min(unclaimed, Math.min(allowed, funds));
        if (amount > 0)
            _payRewards(token, amount);
    }

    /// @dev Releases the pool's due payout at most every `POOL_RELEASE_INTERVAL`, so this contract
    /// holds what oxend has credited from the pool
    function _releasePool() private {
        if (block.timestamp >= lastPoolReleaseTrigger + POOL_RELEASE_INTERVAL) {
            lastPoolReleaseTrigger = block.timestamp;
            foundationPool.payoutReleased();
        }
    }

    /// @notice Claim the available rewards in every token the pool pays out for the active wallet
    /// invoking the claim, each up to its claim limit.
    function claimRewards() public {
        _releasePool();
        IERC20[] memory tokens = foundationPool.currencies();
        for (uint256 i = 0; i < tokens.length; ) {
            _claimAvailable(tokens[i]);
            unchecked { i += 1; }
        }
    }

    /// @notice Claim the available `token` rewards for the active wallet invoking the claim, up to
    /// its claim limit.
    function claimTokenRewards(IERC20 token) public {
        _releasePool();
        _claimAvailable(token);
    }

    /// @notice Claim a specific amount of SESH rewards for the active wallet invoking the claim.
    /// @param amount The amount of rewards to claim.
    function claimRewards(uint256 amount) public {
        _releasePool();
        (uint256 unclaimed, uint256 allowed, uint256 funds) = _claimBounds(designatedToken);
        if (amount > unclaimed) revert MaxClaimExceeded();
        if (amount > allowed) revert ClaimThresholdExceeded();
        if (amount > funds) revert InsufficientRewardFunds();
        _payRewards(designatedToken, amount);
    }

    /// MANAGING BLS PUBLIC KEY LIST
    /// This section contains all the functions necessary to add and exit
    /// service nodes from the service nodes linked list. The regular process
    /// for a new user is to call `addBLSPublicKey` with the details of their
    /// service node. The smart contract will do some verification over the bls
    /// key, take a staked amount of SENT tokens, and then add this node to
    /// its internal public key list. Keys that are in this list will be able to
    /// participate in BLS signing events going forward (such as allowing the
    /// withdrawal of funds and exit of other BLS keys)
    ///
    /// To leave the network and get the staked amount back the user should
    /// first initate the exit of their key by calling
    /// `initiateExitBLSPublicKey` this function simply notifys the network
    /// and begins a timer of 15 days which the user must wait before they can
    /// exit. Once the 15 days has passed the network will then provide a bls
    /// signature so the user can call `exitBLSPublicKeyWithSignature` which
    /// will exit their public key from the linked list. Once this occurs the
    /// network will then allow the user to claim their stake back via the
    /// `updateRewards` and `claimRewards` functions.

    /// @notice Adds a BLS public key to the list of service nodes. Requires
    /// a proof of possession BLS signature to prove user controls the public
    /// key being added.
    ///
    /// @param blsPubkey 64 byte BLS public key for the service node.
    /// @param blsSignature 128 byte BLS proof of possession signature that
    /// proves ownership of the `blsPubkey`.
    /// @param serviceNodeParams The service node to add including the ed25519
    /// public key and signature that proves ownership of the private component
    /// of the public key and the desired fee the operator is charging.
    /// @param contributors Optional array of contributors for
    /// multi-contribution nodes. If specified, the first entry must be set to
    /// the operator of the node (the current interacting wallet e.g:
    /// `msg.sender`).
    ///
    /// If this list is empty, it is assumed that the node is to be registered
    /// as a solo node with the beneficiary set to the current interacting
    /// wallet.
    ///
    /// Once `newToken` is set, only grandfathered nodes can stake SESH.
    function addBLSPublicKey(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors
    ) external whenNotPaused whenStarted {
        _addBLSPublicKey(blsPubkey, blsSignature, serviceNodeParams, contributors, false);
    }

    /// @notice As `addBLSPublicKey`, staking `newTokenStakingRequirement` of `newToken`.
    function addBLSPublicKeyNewToken(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors
    ) external whenNotPaused whenStarted {
        _addBLSPublicKey(blsPubkey, blsSignature, serviceNodeParams, contributors, true);
    }

    function _addBLSPublicKey(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors,
        bool inNewToken
    ) private {
        (IERC20 token, uint256 requirement) = _lane(inNewToken);
        uint256 contributorsLength = contributors.length;
        if (requirement == 0)
            revert PositiveNumberRequirement();
        if (contributorsLength > maxContributors)
            revert MaxContributorsExceeded();
        if (serviceNodeParams.fee > MAX_FEE)
            revert FeeTooHigh(serviceNodeParams.fee);
        if (contributorsLength > 0) {
            uint256 totalAmount = 0;
            for (uint256 i = 0; i < contributorsLength; ) {
                if (contributors[i].stakedAmount == 0)
                    revert ZeroContribution(i);
                totalAmount += contributors[i].stakedAmount;
                unchecked { i += 1; }
            }
            if (totalAmount != requirement)
                revert ContributionTotalMismatch(requirement, totalAmount);

            // The operator must contribute >= 25% of the total staking requirement:
            if (contributors[0].stakedAmount * 4 < requirement)
                revert InsufficientOperatorContribution(contributors[0].stakedAmount);
        } else {
            contributors       = new Contributor[](1);
            contributors[0]    = Contributor(Staker(/*addr*/ msg.sender, /*beneficiary*/ msg.sender), requirement);
            contributorsLength = contributors.length;
        }

        if (_isLegacy(inNewToken))
            _useGrandfathered(serviceNodeParams.serviceNodePubkey, contributors[0].staker.beneficiary);

        uint64 serviceNodeID = serviceNodeIDs[BN256G1.getKeyForG1Point(blsPubkey)];
        if (serviceNodeID != 0)
            revert BLSPubkeyAlreadyExists(serviceNodeID);

        // NOTE: 1st contributor _may_ differ from `msg.sender`. In a solo node
        // configuration, the operator calls `addBLSPublicKey` directly, then,
        // `msg.sender` is the same as the 1st contributor:
        //
        //   msg.sender      => operator
        //   1st contributor => operator
        //
        // In a multi-contribution configuration, a multi-contribution contract
        // is instantiated and that contract calls `addBLSPublicKey` when the
        // stake is fulfilled. This leads to the other scenario:
        //
        //   msg.sender      => address of multi-contribution contract
        //   1st contributor => actual operator
        //
        // It is not possible to instantiate a multi-contribution contract with
        // 0 contributors so it's impossible to assign the operator as the
        // multi-contribution contract itself in the branch where no
        // contributors are specified.
        //
        // Because of this, there's a distinction between whether we use the
        // operator _or_ msg.sender in the following code. We transfer tokens
        // from `msg.sender` but we validate the proof-of-possession with the
        // operator.
        address operator = contributors[0].staker.addr;
        _validateProofOfPossession(blsPubkey, blsSignature, operator, serviceNodeParams.serviceNodePubkey);

        (uint64 allocID, ServiceNode storage sn) = serviceNodeAdd(blsPubkey, serviceNodeParams.serviceNodePubkey);
        sn.deposit                               = requirement;
        sn.operator                              = operator;
        for (uint256 i = 0; i < contributorsLength; ) {
            sn.contributors.push(contributors[i]);
            unchecked { i += 1; }
        }
        if (inNewToken)
            stakedInNewToken[allocID] = true;
        totalStaked[token] += requirement;

        updateBLSNonSignerThreshold();
        if (inNewToken)
            emit NewServiceNodeV3(allocID, msg.sender, blsPubkey, serviceNodeParams, contributors);
        else
            emit NewServiceNodeV2(allocID, msg.sender, blsPubkey, serviceNodeParams, contributors);
        SafeERC20.safeTransferFrom(token, msg.sender, address(this), requirement);
    }

    function _useGrandfathered(uint256 ed25519Pubkey, address beneficiary) private {
        Grandfathered storage entry = grandfathered[ed25519Pubkey];
        if (entry.beneficiary != beneficiary || entry.expiry < block.timestamp)
            revert NotGrandfathered(ed25519Pubkey);
        entry.expiry = STAKED;
    }

    /// @dev A lane's token and staking requirement: SESH, or `newToken`
    function _lane(bool inNewToken) private view returns (IERC20, uint256) {
        return inNewToken ? (newToken, newTokenStakingRequirement) : (designatedToken, stakingRequirement);
    }

    /// @dev Whether a stake in this lane is a legacy SESH stake: once `newToken` is set, SESH only
    /// takes grandfathered nodes, and liquidations pay out `newToken` instead
    function _isLegacy(bool inNewToken) private view returns (bool) {
        return !inNewToken && address(newToken) != address(0);
    }

    /// @dev This is internal to allow overriding in tests to bypass the BLS check.
    function _validateProofOfPossession(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        address caller,
        uint256 serviceNodePubkey
    ) internal virtual {
        bytes memory encodedMessage = abi.encodePacked(
            proofOfPossessionTag,
            blsPubkey.X,
            blsPubkey.Y,
            caller,
            serviceNodePubkey
        );
        BN256G2.G2Point memory Hm = _hashToG2(encodedMessage);

        BN256G2.G2Point memory signature = BN256G2.G2Point(
            [blsSignature.sigs1, blsSignature.sigs0],
            [blsSignature.sigs3, blsSignature.sigs2]
        );
        if (!Pairing.pairing2(BN256G1.P1(), signature, BN256G1.negate(blsPubkey), Hm)) {
            revert InvalidBLSProofOfPossession();
        }
    }

    function validateProofOfPossession(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        address caller,
        uint256 serviceNodePubkey
    ) external {
        _validateProofOfPossession(blsPubkey, blsSignature, caller, serviceNodePubkey);
    }

    /// @notice Initiates a request for the service node to leave the network by
    /// their service node ID.
    ///
    /// @dev This simply notifies the network that the node wishes to leave
    /// the network. There will be a delay before the network allows this node
    /// to exit gracefully. Should be called first and later once the network
    /// is happy for node to exit the user should call
    /// `exitBLSPublicKeyWithSignature` with a valid aggregate BLS signature
    /// returned by the network.
    ///
    /// @param serviceNodeID The ID of the service node to be exited.
    function initiateExitBLSPublicKey(uint64 serviceNodeID) public whenNotPaused {
        _initiateExitBLSPublicKey(serviceNodeID, msg.sender);
    }

    /// @param serviceNodeID The ID of the service node to be exited.
    /// @param caller The address of a contributor associated with the service
    /// node that is initiating the exit.
    function _initiateExitBLSPublicKey(uint64 serviceNodeID, address caller) internal whenStarted {
        bool isContributor         = false;
        bool isSmall               = false; // "small" means less than 25% of the SN total stake

        ServiceNode storage sn     = _serviceNodes[serviceNodeID];
        uint256 contributorsLength = sn.contributors.length;
        for (uint256 i = 0; i < contributorsLength; ) {
            Contributor storage contributor = sn.contributors[i];
            if (contributor.staker.addr == caller) {
                isContributor = true;
                isSmall       = (SMALL_CONTRIBUTOR_DIVISOR * contributor.stakedAmount) < sn.deposit;
                break;
            }
            unchecked { i += 1; }
        }

        if (!isContributor)
            revert CallerNotContributor(serviceNodeID, caller);

        if (sn.leaveRequestTimestamp == 0) {
            if (isSmall && block.timestamp < sn.addedTimestamp + SMALL_CONTRIBUTOR_LEAVE_DELAY)
                revert SmallContributorLeaveTooEarly(serviceNodeID, caller);
            sn.leaveRequestTimestamp = block.timestamp;
        } else {
            // Otherwise this node is already unlocking, but we allow a repeated call to reissue the
            // event (in case the original did not get properly handled by the oxen chain for some
            // reason).
            uint256 endTimestamp = sn.latestLeaveRequestTimestamp + MIN_TIME_BEFORE_REPEATED_LEAVE_REQUEST;
            if (block.timestamp < endTimestamp)
                revert LeaveRequestTooEarly(serviceNodeID, endTimestamp, block.timestamp);
        }

        sn.latestLeaveRequestTimestamp = block.timestamp;
        emit ServiceNodeExitRequest(serviceNodeID, caller, sn.blsPubkey);
    }

    /// @notice Exits a BLS public key using an aggregated BLS signature from
    /// the network.
    ///
    /// @dev This is the usual path for a node to exit the network.
    /// Anyone can call this function but only the user being exited will
    /// benefit from calling this. Once exited from the smart contracts list
    /// the network will release the staked amount.
    ///
    /// @param blsPubkey 64 byte BLS public key for the service node to be
    /// exited.
    /// @param timestamp The signature creation time.
    /// @param blsSignature 128 byte BLS signature that affirms that the
    /// `blsPubkey` is to be exited.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function exitBLSPublicKeyWithSignature(
        BN256G1.G1Point calldata blsPubkey,
        uint256 timestamp,
        BLSSignatureParams calldata blsSignature,
        uint64[] memory ids
    ) external whenNotPaused whenStarted hasEnoughSigners(ids.length) {

        (uint64 serviceNodeID,) = _validateBLSExitWithSignature(
            blsPubkey, timestamp, blsSignature, exitTag, ids);

        _exitBLSPublicKey(serviceNodeID, _serviceNodes[serviceNodeID].deposit);
    }

    /// @notice Exit a BLS public key after the required wait time on leave
    /// request has transpired.
    ///
    /// @dev This can be called without a signature because the node has
    /// waited the duration permitted to exit the network without a signature.
    ///
    /// @param serviceNodeID The ID of the service node to be exited.
    function exitBLSPublicKeyAfterWaitTime(uint64 serviceNodeID) external whenNotPaused whenStarted {
        uint256 leaveRequestTimestamp = _serviceNodes[serviceNodeID].leaveRequestTimestamp;
        if (leaveRequestTimestamp == 0)
            revert LeaveRequestNotInitiatedYet(serviceNodeID);

        uint256 endTimestamp = leaveRequestTimestamp + MAX_SERVICE_NODE_EXIT_WAIT_TIME;
        if (block.timestamp < endTimestamp)
            revert LeaveRequestTooEarly(serviceNodeID, endTimestamp, block.timestamp);

        _exitBLSPublicKey(serviceNodeID, _serviceNodes[serviceNodeID].deposit);
    }

    /// @dev Internal function to exit a service node from the contract. This
    /// function updates the linked-list and mapping information for the specified
    /// `serviceNodeID`.
    ///
    /// @param serviceNodeID The ID of the service node to be exited.
    function _exitBLSPublicKey(uint64 serviceNodeID, uint256 returnedAmount) internal {
        ServiceNode storage sn        = _serviceNodes[serviceNodeID];
        BN256G1.G1Point memory pubkey = sn.blsPubkey;
        bool inNewToken               = stakedInNewToken[serviceNodeID];
        (IERC20 token, )              = _lane(inNewToken);
        totalStaked[token]           -= sn.deposit;

        if (!inNewToken && (sn.addedTimestamp < grandfatherCutoff || grandfathered[sn.ed25519Pubkey].expiry == STAKED))
            grandfathered[sn.ed25519Pubkey] = Grandfathered(sn.contributors[0].staker.beneficiary,
                                                            uint64(block.timestamp + grandfatherWindow));
        delete stakedInNewToken[serviceNodeID];

        serviceNodeDelete(serviceNodeID);

        updateBLSNonSignerThreshold();
        emit ServiceNodeExit(serviceNodeID, msg.sender, returnedAmount, pubkey);
    }

    /// @notice Minimum time before a node may exit (normally or via liquidation). This prevents
    /// front-running exits where a malicious entity could obtain a "not on the network" signature
    /// from service nodes in the short period before the registration is observed on the Oxen chain.
    /// 2 hours matches the initial decommission credit of Oxen nodes (and so shortly over 2 hours is
    /// the soonest we could expect to see a legitimate deregistration/liquidation request).
    ///
    /// @dev This is internal to allow overriding in local-devnet integration tests to bypass the
    /// time requirement.
    function minimumExitAge() virtual internal returns (uint64 result) { result = 2 hours; }

    /// @dev Internal function to handle common liquidate/exit checks when
    /// exiting/liquidating with a service node network signature.
    ///
    /// @return serviceNodeID the ID of the service node containing `blsPubkey`
    /// @return node the ServiceNode info for the node
    function _validateBLSExitWithSignature(
        BN256G1.G1Point calldata blsPubkey,
        uint256 timestamp,
        BLSSignatureParams calldata blsSignature,
        bytes32 signatureTag,
        uint64[] memory ids
    ) internal returns (uint64 serviceNodeID, ServiceNode memory node) {

        bytes memory pubkeyBytes = BN256G1.getKeyForG1Point(blsPubkey);
        serviceNodeID = serviceNodeIDs[pubkeyBytes];
        if (serviceNodeID == 0)
            revert BLSPubkeyDoesNotExist(blsPubkey);
        if (signatureTimestampHasExpired(timestamp)) {
            revert SignatureExpired(serviceNodeID, timestamp, block.timestamp);
        }

        node = _serviceNodes[serviceNodeID];
        if (blsPubkey.X != node.blsPubkey.X || blsPubkey.Y != node.blsPubkey.Y) {
            revert BLSPubkeyDoesNotMatch(serviceNodeID, blsPubkey);
        }

        if (block.timestamp < node.addedTimestamp + minimumExitAge())
            revert ExitTooEarly(serviceNodeID, node.addedTimestamp, block.timestamp);

        _validateSignedMessage(abi.encodePacked(signatureTag, blsPubkey.X, blsPubkey.Y, timestamp), blsSignature, ids);
    }

    /// @notice Exits a service node by liquidating their node from the
    /// network rewarding the caller for maintaining the list.
    ///
    /// This function can be called by anyone, but requires the network to
    /// approve the liquidation by aggregating a valid BLS signature. The nodes
    /// will only provide this signature if the consensus rules permit the node
    /// to be forcibly exited (e.g. the node was deregistered by consensus in
    /// Oxen's state-chain, or does not exist on the Oxen chain).
    ///
    /// @param blsPubkey 64 byte BLS public key for the service node to be
    /// exited.
    /// @param timestamp The signature creation time.
    /// @param blsSignature 128 byte BLS signature that affirms that the
    /// `blsPubkey` is to be liquidated.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function liquidateBLSPublicKeyWithSignature(
        BN256G1.G1Point calldata blsPubkey,
        uint256 timestamp,
        BLSSignatureParams calldata blsSignature,
        uint64[] memory ids
    ) external whenNotPaused whenStarted hasEnoughSigners(ids.length) {

        (uint64 serviceNodeID, ServiceNode memory node) = _validateBLSExitWithSignature(
            blsPubkey, timestamp, blsSignature, liquidateTag, ids);

        emit ServiceNodeLiquidated(serviceNodeID, msg.sender, node.blsPubkey);
        bool inNewToken = stakedInNewToken[serviceNodeID];
        bool legacy     = _isLegacy(inNewToken);
        // NOTE: Once `newToken` is set every penalty is `newToken`'s.  A legacy SESH node is slashed the
        // SESH that `seshSwap` turns into it (at the rate it previews for 1e36, rounded up), and that SESH
        // is swapped before paying out.
        (IERC20 token, uint256 requirement) = _lane(inNewToken || legacy);
        (uint256 liquidatorAmount, uint256 poolAmount) = _penalty(requirement);
        uint256 slashed = liquidatorAmount + poolAmount;
        if (legacy)
            slashed = Math.ceilDiv(slashed * 1e36, seshSwap.previewRedeem(1e36));
        uint256 operatorStake = node.contributors[0].stakedAmount;
        bool capped = slashed > operatorStake;
        if (capped)
            slashed = operatorStake;

        _exitBLSPublicKey(serviceNodeID, node.deposit - slashed);

        uint256 proceeds = slashed;
        if (legacy && slashed > 0) {
            // NOTE: Pays out only the rise in the free `newToken` balance, never other funds, so a swap
            // paying another token adds nothing to pay out
            uint256 held = _freeBalance(token);
            SafeERC20.forceApprove(designatedToken, address(seshSwap), slashed);
            seshSwap.redeemTo(slashed, address(this));
            proceeds = _freeBalance(token) - held;
        }
        if (capped)
            liquidatorAmount = (proceeds * liquidatorRewardRatio) / (liquidatorRewardRatio + poolShareOfLiquidationRatio);
        poolAmount = proceeds - liquidatorAmount;

        if (liquidatorAmount > 0) SafeERC20.safeTransfer(token, msg.sender, liquidatorAmount);
        if (poolAmount > 0) {
            SafeERC20.forceApprove(token, address(foundationPool), poolAmount);
            foundationPool.deposit(token, poolAmount);
        }
    }

    function _penalty(uint256 requirement) private view returns (uint256 liquidatorAmount, uint256 poolAmount) {
        uint256 ratioSum = poolShareOfLiquidationRatio + liquidatorRewardRatio + recipientRatio;
        liquidatorAmount = (requirement * liquidatorRewardRatio) / ratioSum;
        poolAmount = requirement * poolShareOfLiquidationRatio == 0
            ? 0
            : (requirement * poolShareOfLiquidationRatio - 1) / ratioSum + 1;
    }

    /// @notice Seeds the public key list with an initial set of service nodes.
    ///
    /// This function can only be called after deployment of the contract by the
    /// owner, and, prior to starting the contract.
    ///
    /// @dev This should be called before the hardfork by the foundation to
    /// ensure the public key list is ready to operate. The foundation will
    /// enumerate the keys from Session Nodes in C++ via cryptographic proofs
    /// which include a proof-of-possession to verify that the
    /// Session Node has the secret-component of the BLS public key they are
    /// declaring. Each service node will have its deposit balance set to the
    /// current staking requirement.
    ///
    /// Depending on the number of nodes that must be seeded, this function
    /// may necessarily be called multiple times due to gas limits.
    ///
    /// @param nodes Array of service nodes to seed the smart contract with
    function seedPublicKeyList(SeedServiceNode[] calldata nodes) external onlyOwner {
        if (isStarted)
            revert ContractAlreadyStarted();

        uint256 nodesLength = nodes.length;
        for (uint256 i = 0; i < nodesLength; ) {
            SeedServiceNode calldata node = nodes[i];

            // NOTE: Basic sanity checks
            if (node.contributors.length <= 0)
                revert InsufficientContributors();
            if (node.contributors.length > maxContributors)
                revert MaxContributorsExceeded();

            // NOTE: Add node to the smart contract
            (uint64 allocID, ServiceNode storage sn) = serviceNodeAdd(node.blsPubkey, node.ed25519Pubkey);
            sn.deposit                               = stakingRequirement;
            sn.operator                              = node.contributors[0].staker.addr;
            sn.addedTimestamp                        = node.addedTimestamp;

            uint256 stakedAmountSum        = 0;
            uint256 nodeContributorsLength = node.contributors.length;
            for (uint256 contribIndex = 0; contribIndex < nodeContributorsLength; ) {
                Contributor calldata contributor  = node.contributors[contribIndex];
                stakedAmountSum                  += contributor.stakedAmount;
                if (contributor.staker.addr == address(0))
                    revert NullAddress();
                sn.contributors.push(contributor);
                unchecked { contribIndex += 1; }
            }

            if (stakedAmountSum != stakingRequirement)
                revert ContributionTotalMismatch(stakingRequirement, stakedAmountSum);

            emit NewSeededServiceNode(allocID, node.blsPubkey, node.ed25519Pubkey);
            unchecked { i += 1; }
        }
        totalStaked[designatedToken] += stakingRequirement * nodesLength;

        updateBLSNonSignerThreshold();
    }

    /// @notice Add the service node with the specified BLS public key to
    /// the service node list. EVM revert if the service node already exists.
    ///
    /// @return id The ID allocated for the service node and a pointer to its storage (equivalent to
    /// `_serviceNodes[id]`).
    function serviceNodeAdd(BN256G1.G1Point memory blsPubkey, uint256 ed25519Pubkey) internal returns (uint64 id, ServiceNode storage sn) {
        // NOTE: Check keys
        if (blsPubkey.X == 0 || blsPubkey.Y == 0)
            revert NullBLSPubkey();

        if (ed25519Pubkey == 0)
            revert NullEd25519Pubkey();

        // NOTE: Check if the service node already exists
        // (e.g. <BLS Key> -> <SN> mapping)
        bytes memory blsPubkeyBytes = BN256G1.getKeyForG1Point(blsPubkey);

        // NOTE: Check that keys aren't reused from any currently active node.
        if (serviceNodeIDs[blsPubkeyBytes] != LIST_SENTINEL)
            revert BLSPubkeyAlreadyExists(serviceNodeIDs[blsPubkeyBytes]);

        if (ed25519ToServiceNodeID[ed25519Pubkey] != LIST_SENTINEL)
            revert Ed25519PubkeyAlreadyExists(ed25519ToServiceNodeID[ed25519Pubkey]);

        // NOTE: After the contract has started (e.g. the contract has been
        // seeded) we limit the number of public keys permitted to be aggregated
        // within a single block.
        if (isStarted) {
            if (lastHeightPubkeyWasAggregated < block.number) {
                lastHeightPubkeyWasAggregated  = block.number;
                numPubkeyAggregationsForHeight = 0;
            }
            numPubkeyAggregationsForHeight++;

            uint256 limit = maxPermittedPubkeyAggregations();
            if (numPubkeyAggregationsForHeight > limit)
                revert MaxPubkeyAggregationsExceeded();
        }

        id = nextServiceNodeID++;
        ++totalNodes;

        // NOTE: Create service node slot and patch up the slot links.
        //
        // The following is the insertion pattern in a doubly-linked list
        // with sentinel at index 0
        //
        // ```c
        // node->next       = sentinel;
        // node->prev       = sentinel->prev;
        // node->next->prev = node;
        // node->prev->next = node;
        // ```
        sn                           = _serviceNodes[id];
        ServiceNode storage sentinel = _serviceNodes[LIST_SENTINEL];

        uint64 prev                  = sentinel.prev;
        sn.next                      = LIST_SENTINEL; // node->next       = sentinel
        sn.prev                      = prev;          // node->prev       = sentinel->prev
        sentinel.prev                = id;            // node->next->prev = node
        _serviceNodes[prev].next     = id;            // node->prev->next = node

        // NOTE: Assign node info
        sn.blsPubkey                 = blsPubkey;
        sn.addedTimestamp            = block.timestamp;
        sn.ed25519Pubkey             = ed25519Pubkey;

        // NOTE: Update key mappings
        ed25519ToServiceNodeID[ed25519Pubkey] = id;

        // NOTE: Create mapping from <BLS Key> -> <SN Linked List Index>
        serviceNodeIDs[blsPubkeyBytes] = id;

        if (totalNodes == 1) {
            _aggregatePubkey = blsPubkey;
        } else {
            _aggregatePubkey = BN256G1.add(_aggregatePubkey, blsPubkey);
        }

        return (id, sn);
    }

    /// @notice Delete the node with `nodeID`
    /// @param nodeID The ID of the node to delete
    function serviceNodeDelete(uint64 nodeID) internal {
        if (totalNodes <= 0)
            revert InsufficientNodes();
        if (nodeID == LIST_SENTINEL) revert DeleteSentinelNodeNotAllowed();

        ServiceNode memory node = _serviceNodes[nodeID];

        // The following is the deletion pattern in a doubly-linked list
        // with sentinel at index 0
        //
        // ```c
        // node->next->prev = node->prev;
        // node->prev->next = node->next;
        // ```
        _serviceNodes[node.next].prev = node.prev;
        _serviceNodes[node.prev].next = node.next;

        // NOTE: Update aggregate BLS key
        _aggregatePubkey = BN256G1.add(_aggregatePubkey, BN256G1.negate(node.blsPubkey));

        // NOTE: Retrieve node keys
        bytes  memory blsPubkeyBytes = BN256G1.getKeyForG1Point(node.blsPubkey);

        // NOTE: Delete mappings
        delete ed25519ToServiceNodeID[node.ed25519Pubkey];
        delete serviceNodeIDs[blsPubkeyBytes];

        // NOTE: Delete node from EVM storage
        delete _serviceNodes[nodeID];

        totalNodes -= 1;
    }

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                        Governance                        //
    //                                                          //
    //////////////////////////////////////////////////////////////

    // @notice Publically allow anyone to recalculate the total nodes and
    // aggregate public key in the smart contract
    function rederiveTotalNodesAndAggregatePubkey() public {
        totalNodes = 0;
        uint64 currentNode = _serviceNodes[LIST_SENTINEL].next;
        while (currentNode != LIST_SENTINEL) {
            ServiceNode storage sn = _serviceNodes[currentNode];
            if (totalNodes == 0) {
                _aggregatePubkey = sn.blsPubkey;
            } else {
                _aggregatePubkey = BN256G1.add(_aggregatePubkey, sn.blsPubkey);
            }
            currentNode = sn.next;
            unchecked { totalNodes += 1; }
        }
    }

    /// @notice Updates the internal threshold for how many non signers an
    /// aggregate signature can contain before being invalid
    function updateBLSNonSignerThreshold() internal {
        uint256 oneThirdOfNodes = totalNodes / 3;
        blsNonSignerThreshold = oneThirdOfNodes > blsNonSignerThresholdMax ? blsNonSignerThresholdMax : oneThirdOfNodes;
    }

    /// @notice Contract begins locked and owner can start after nodes have been
    /// populated and hardfork has begun
    function start() public onlyOwner {
        isStarted = true;
    }

    /// @notice Pause will prevent BLS keys from being added, exited or
    /// liquidated, and rewards balances from being updated with a network
    /// signature (`addBLSPublicKey`, `addBLSPublicKeyNewToken`,
    /// `initiateExitBLSPublicKey`, `exitBLSPublicKeyWithSignature`,
    /// `exitBLSPublicKeyAfterWaitTime`, `liquidateBLSPublicKeyWithSignature`,
    /// `updateRewardsBalance` and `updateRewardsBalances`).
    /// @dev Pausing does not affect claims: redemptions are instead
    /// rate-limited by `claimLimits` per `claimCycle`.
    function pause() public onlyOwner {
        _pause();
    }

    /// @notice Unpause will allow the functions blocked by `pause` to work as
    /// usual
    function unpause() public onlyOwner {
        _unpause();
    }

    /// @notice Setter function for staking requirement, only callable by owner
    /// @param newRequirement the value being changed to
    function setStakingRequirement(uint256 newRequirement) public onlyOwner {
        if (newRequirement <= 0)
            revert PositiveNumberRequirement();
        stakingRequirement = newRequirement;
        emit StakingRequirementUpdated(newRequirement);
    }

    /// @notice Setter function for the `newToken` staking requirement, only callable by owner
    /// @param newRequirement the value being changed to
    function setNewTokenStakingRequirement(uint256 newRequirement) public onlyOwner {
        if (newRequirement <= 0)
            revert PositiveNumberRequirement();
        newTokenStakingRequirement = newRequirement;
        emit NewTokenStakingRequirementUpdated(newRequirement);
    }

    /// @notice Set how long a grandfathered node may take to re-stake SESH after leaving, only
    /// callable by owner
    function setGrandfatherWindow(uint256 newWindow) public onlyOwner {
        grandfatherWindow = newWindow;
        emit GrandfatherWindowUpdated(newWindow);
    }

    /// @notice Set the swap that turns a legacy SESH node's liquidation penalty into `newToken`, only
    /// callable by owner.  Until it is set, liquidating a legacy SESH node reverts.
    function setSeshSwap(ITokenSwap swap) external onlyOwner {
        seshSwap = swap;
        emit SeshSwapUpdated(swap);
    }

    /// @notice Records grandfathered nodes that left, or re-staked, after `grandfatherCutoff` but
    /// before the upgrade that started recording them.  A re-staked node's `expiry` is
    /// `type(uint64).max`.  Only callable by owner.
    function seedGrandfathered(GrandfatheredSeed[] calldata seeds) external onlyOwner {
        for (uint256 i = 0; i < seeds.length; ) {
            grandfathered[seeds[i].ed25519Pubkey] = seeds[i].entry;
            unchecked { i += 1; }
        }
    }

    /// @notice Setter function for signature expiry, only callable by owner
    /// @param newExpiry the value being changed to
    function setSignatureExpiry(uint256 newExpiry) public onlyOwner {
        if (newExpiry <= 0)
            revert PositiveNumberRequirement();
        signatureExpiry = newExpiry;
        emit SignatureExpiryUpdated(newExpiry);
    }

    /// @notice Max number of permitted non-signers during signature aggregation
    /// applied when one third of the nodes exceeds this value. Only callable by
    /// the owner.
    /// @param newMax The new maximum non-signer threshold
    function setBLSNonSignerThresholdMax(uint256 newMax) public onlyOwner {
        if (newMax <= 0)
            revert PositiveNumberRequirement();
        blsNonSignerThresholdMax = newMax;
        emit BLSNonSignerThresholdMaxUpdated(newMax);
    }

    /// @notice Set the maximum amount of `token` rewards allowed to be claimed
    /// for a given cycle, in its atomic units. Claims stop at this amount until
    /// the next `claimCycle`.
    function setClaimThreshold(IERC20 token, uint256 newMax) public onlyOwner {
        if (newMax <= 0)
            revert PositiveNumberRequirement();
        claimLimits[token].limit = newMax;
        emit ClaimThresholdUpdated(token, newMax);
    }

    /// @notice Set the duration in seconds of how long each cycle is. Each
    /// cycle caps the maximum number of rewards allowed to be claimed for that
    /// period.
    function setClaimCycle(uint256 newValue) public onlyOwner {
        if (newValue <= 0)
            revert PositiveNumberRequirement();
        claimCycle = newValue;
        emit ClaimCycleUpdated(newValue);
    }

    /// @notice Sets the three ratio values that define the penalty and
    /// transfers issued for liquidations.  All values are a ratio with respect
    /// to the sum of the three values (liquidator+pool+recipient) and apply to
    /// the stake of the operator of the node being liquidated.  The recipient
    /// ratio value must be at least 3/4 of the total ratio sum.
    function setLiquidationRatios(uint256 liquidator, uint256 pool, uint256 recipient) public onlyOwner {
        if (recipient <= 0)
            revert PositiveNumberRequirement();

        // The liquidator and pool amounts are deducted (on the oxend side) from the operator
        // stakes, which we can only guarantee will be up to 1/4 of the total stake (equivalently,
        // up to 1/3 as much as the recipient amount).  If this ratio was ever set higher, we would
        // potentially reward the liquidator and pool with more reward from the rewards contract
        // than the Oxen chain is capable of removing from the operator stake and we would end up
        // with more owed on the Oxen chain than is in the rewards contract.
        if ((liquidator + pool) * 3 > recipient)
            revert LiquidatorPenaltyTooHigh();

        liquidatorRewardRatio = liquidator;
        poolShareOfLiquidationRatio = pool;
        recipientRatio = recipient;

        emit LiquidationRatiosUpdated(liquidatorRewardRatio, poolShareOfLiquidationRatio, recipientRatio);
    }

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                Non-state-changing functions              //
    //                                                          //
    //////////////////////////////////////////////////////////////

    /// @notice Validate the signature against `hashToVerify` by negating the
    /// list of non-signers from the aggregate BLS public key stored on the
    /// smart contract.
    ///
    /// This function reverts if the signature can not be verified against
    /// `hashToVerify`.
    ///
    /// @dev This is internal to allow overriding in tests to bypass the BLS check.
    function validateSignatureOrRevert(
        uint64[] memory listOfNonSigners,
        BLSSignatureParams memory blsSignature,
        BN256G2.G2Point memory hashToVerify
    ) internal virtual {
        BN256G1.G1Point memory blsPubkey;
        uint256 listOfNonSignersLength = listOfNonSigners.length;
        for (uint256 i = 0; i < listOfNonSignersLength; ) {
            uint64 serviceNodeID = listOfNonSigners[i];
            blsPubkey = BN256G1.add(blsPubkey, _serviceNodes[serviceNodeID].blsPubkey);
            unchecked { i += 1; }
        }

        blsPubkey = BN256G1.add(_aggregatePubkey, BN256G1.negate(blsPubkey));
        BN256G2.G2Point memory signature = BN256G2.G2Point(
            [blsSignature.sigs1, blsSignature.sigs0],
            [blsSignature.sigs3, blsSignature.sigs2]
        );

        BN256G1.G1Point memory negPubkey = BN256G1.negate(blsPubkey);
        if (!Pairing.pairing2(BN256G1.P1(), signature, negPubkey, hashToVerify)) {
            revert InvalidBLSSignature(blsPubkey);
        }
    }

    /// @notice Verify that time-since the timestamp has not exceeded the expiry
    /// threshold `signatureExpiry`.
    /// @return result True if the timestamp has expired, false otherwise.
    function signatureTimestampHasExpired(uint256 timestamp) private view returns (bool result) {
        result = block.timestamp > timestamp + signatureExpiry;
        return result;
    }

    /// @notice The maximum number of pubkey aggregations permitted for the
    /// current block height.
    ///
    /// @dev This is currently defined as max(20, 2 percent of the network).
    ///
    /// This value is used in tandem with `numPubkeyAggregationsForHeight`
    /// which tracks the current number of aggregations thus far for the current
    /// block in the blockchain. This counter gets reset to 0 for each new
    /// block.
    function maxPermittedPubkeyAggregations() public view returns (uint256 result) {
        uint256 twoPercentOfTotalNodes = totalNodes * 2 / 100;
        result = twoPercentOfTotalNodes > MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND
                                        ? twoPercentOfTotalNodes
                                        : MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND;
    }

    /// @notice Getter for a single service node given their service node ID
    /// @param serviceNodeID the unique identifier of the service node
    /// @return Service Node Struct from the linked list of all nodes
    function serviceNodes(uint64 serviceNodeID) external view returns (ServiceNode memory) {
        return _serviceNodes[serviceNodeID];
    }

    /// @notice A recipient's lifetime rewards and claimed amounts in `token`
    function recipientBalances(address recipientAddress, IERC20 token) external view returns (uint256 rewards, uint256 claimed) {
        Recipient storage recipient = _recipient(recipientAddress, token);
        return (recipient.rewards, recipient.claimed);
    }

    function _recipient(address recipientAddress, IERC20 token) private view returns (Recipient storage) {
        return address(token) == address(designatedToken) ? recipients[recipientAddress]
                                                          : _tokenRecipients[recipientAddress][token];
    }

    function _freeBalance(IERC20 token) private view returns (uint256) {
        uint256 balance = token.balanceOf(address(this));
        uint256 staked  = totalStaked[token];
        return balance > staked ? balance - staked : 0;
    }

    /// @notice Getter function for the aggregatePubkey
    function aggregatePubkey() external view returns (BN256G1.G1Point memory) {
        return _aggregatePubkey;
    }

    /// @notice Getter for obtaining all registered service node unique ids + pubkeys at once
    /// @return ids an array of unique ids; and pubkeys an array of the same length of ids of associated pubkeys
    function allServiceNodeIDs() external view returns (uint64[] memory ids, BN256G1.G1Point[] memory pubkeys) {
        ids = new uint64[](totalNodes);
        pubkeys = new BN256G1.G1Point[](totalNodes);

        uint64 currentNode = _serviceNodes[LIST_SENTINEL].next;
        for (uint64 i = 0; currentNode != LIST_SENTINEL; ) {
            ServiceNode storage sn = _serviceNodes[currentNode];
            ids[i]                 = currentNode;
            pubkeys[i]             = sn.blsPubkey;
            currentNode            = sn.next;
            unchecked { i += 1; }
        }

        return (ids, pubkeys);
    }

    /// @dev Builds a tag string using a base tag and contract-specific
    /// information. This is used when signing messages to prevent reuse of
    /// signatures across different domains (chains/functions/contracts)
    ///
    /// @param baseTag The base string for the tag.
    /// @return The constructed tag string.
    function buildTag(string memory baseTag) private view returns (bytes32) {
        return keccak256(bytes(abi.encodePacked(baseTag, block.chainid, address(this))));
    }
}
