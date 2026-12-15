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
import "./libraries/BLS12381.sol";
import "./libraries/SignatureVerifier.sol";

import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

/// @title Service Node Rewards Contract
/// @notice This contract manages the rewards and public keys for service nodes.
/// Stakes are in `designatedToken` (SESH) or, once it is set, `newToken`.  Rewards are paid in every
/// token the pool pays out.
///
/// The contract starts out verifying BN254 signatures from the network.  To move the network to
/// BLS12-381 signatures, the owner pauses the contract, loads the BLS12-381 public key of every
/// node with `loadBLS381Pubkeys`, switches with `activateBLS381` and unpauses.  The switch is
/// permanent.  From then on the BN254 entry points revert with `BLS381ModeActive`, and the
/// BLS12-381 entry points, which revert with `BLS381ModeNotActive` before the switch, take their
/// place.  BLS12-381 messages identify a node by its Ed25519 public key.
///
/// The network only records a node's BLS12-381 key, and only treats the contract as switched,
/// once it has confirmed the corresponding event.  So that an event that the network missed can
/// be emitted again, the owner can still call `loadBLS381Pubkeys` and `activateBLS381` while the
/// contract is paused after the switch: they then emit their events again and change nothing, and
/// no key can change once the contract has switched.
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

    // The domain separation tags of the BLS12-381 signatures that the contract verifies.  Each kind
    // of signed message has its own tag, so that a signature of one kind can never be used as
    // another.  The messages start with the chain id and this contract's address, so the tags do
    // not need to include them.
    bytes internal constant BLS381_REGISTRATION_TAG = "SessionSN-Registration-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";
    bytes internal constant BLS381_REWARDS_TAG = "SessionSN-Rewards-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";
    bytes internal constant BLS381_EXIT_TAG = "SessionSN-Exit-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";
    bytes internal constant BLS381_LIQUIDATE_TAG = "SessionSN-Liquidate-V01-BLS12381G2_XMD:SHA-256_SSWU_RO_";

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
    // The modifiers call these functions, rather than containing the checks, so that the checks are
    // not copied into every function that uses the modifiers: the contract is close to the maximum
    // code size.
    modifier whenStarted() {
        _requireStarted();
        _;
    }

    modifier whenBN254() {
        _requireBN254();
        _;
    }

    modifier whenBLS381() {
        _requireBLS381();
        _;
    }

    modifier hasEnoughSigners(uint256 numberOfNonSigningServiceNodes) {
        _requireEnoughSigners(numberOfNonSigningServiceNodes);
        _;
    }

    function _requireStarted() private view {
        if (!isStarted) {
            revert ContractNotStarted();
        }
    }

    function _requireBN254() private view {
        if (bls381Active) revert BLS381ModeActive();
    }

    function _requireBLS381() private view {
        if (!bls381Active) revert BLS381ModeNotActive();
    }

    function _requireEnoughSigners(uint256 numberOfNonSigningServiceNodes) private view {
        if (numberOfNonSigningServiceNodes > blsNonSignerThreshold) {
            // A caller can list more non-signers than there are nodes.
            uint256 signers = numberOfNonSigningServiceNodes > totalNodes
                ? 0
                : totalNodes - numberOfNonSigningServiceNodes;
            revert InsufficientBLSSignatures(signers, totalNodes - blsNonSignerThreshold);
        }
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

    // The variables below were added after the contract was deployed, and so must stay after all of
    // the variables above.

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

    /// @notice Whether the contract has switched from BN254 to BLS12-381 signatures; see
    /// `activateBLS381`.
    bool public bls381Active;

    /// @notice The number of nodes in the list that have a BLS12-381 public key.  Once
    /// `bls381Active` is set, this always equals `totalNodes`.
    uint256 public bls381KeyCount;

    // The sum of the BLS12-381 public keys of the nodes in the list.
    bytes32[3] private _bls381AggregatePubkey;

    // A node's BLS12-381 public key, or all zeros if it does not have one.  Every key stored here
    // is a valid key in the sense of `BLS12381.isValidPubkey`, which is what allows the aggregate
    // to be maintained with the G1 addition precompile, which does not check the subgroup.
    mapping(uint64 serviceNodeID => bytes32[3] pubkey) private _bls381Pubkeys;

    // EVENTS
    event NewSeededServiceNode(uint64 indexed serviceNodeID, BN256G1.G1Point blsPubkey, uint256 ed25519Pubkey);
    event NewServiceNodeV2(
        uint64 indexed serviceNodeID,
        address initiator,
        BN256G1.G1Point pubkey,
        ServiceNodeParams serviceNode,
        Contributor[] contributors
    );
    // A node staked in `newToken` with a BN254 key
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

    /// @notice A node was registered with a BLS12-381 public key.  This replaces
    /// `NewServiceNodeV2` once `bls381Active` is set.
    /// @param serviceNodeID The ID allocated to the node.
    /// @param initiator The address that registered the node: the operator of a solo node, or the
    /// contribution contract of a multi-contributor node.
    /// @param token The token the node is staked in: `designatedToken` or `newToken`.
    /// @param pubkey The node's 96-byte BLS12-381 public key, X || Y.
    /// @param serviceNode The node's Ed25519 public key, fee and Ed25519 signature.  The signature
    /// is the "v2" signature, of the Ed25519 public key followed by `pubkey`.
    /// @param contributors The node's contributors, the first of which is the operator.
    event NewServiceNodeV3(
        uint64 indexed serviceNodeID,
        address initiator,
        address token,
        bytes32[3] pubkey,
        ServiceNodeParams serviceNode,
        Contributor[] contributors
    );

    /// @notice A contributor requested that a node leave the network.  This replaces
    /// `ServiceNodeExitRequest` once `bls381Active` is set.
    /// @param bls381Pubkey The node's 96-byte BLS12-381 public key, X || Y.  The event that this
    /// replaces carries the node's signing key, and an observer that tracks the signing keys from
    /// events needs the key here without keeping its own table from Ed25519 to BLS12-381 keys.
    event ServiceNodeExitRequestV2(
        uint64 indexed serviceNodeID,
        address initiator,
        uint256 ed25519Pubkey,
        bytes32[3] bls381Pubkey
    );

    /// @notice A node was removed from the contract by an exit or a liquidation.  This replaces
    /// `ServiceNodeExit` once `bls381Active` is set.
    /// @param returnedAmount The amount of the node's stake that the network returns to its
    /// contributors.
    /// @param bls381Pubkey The 96-byte BLS12-381 public key, X || Y, that the node had until it
    /// was removed.  The event that this replaces carries the node's signing key, and an observer
    /// that tracks the aggregate signing key from events needs the key at removal without keeping
    /// its own table from Ed25519 to BLS12-381 keys.
    event ServiceNodeExitV2(
        uint64 indexed serviceNodeID,
        address initiator,
        uint256 returnedAmount,
        uint256 ed25519Pubkey,
        bytes32[3] bls381Pubkey
    );

    /// @notice A node was liquidated.  This replaces `ServiceNodeLiquidated` once `bls381Active`
    /// is set.  It is emitted immediately before the node's `ServiceNodeExitV2`.
    /// @param bls381Pubkey The 96-byte BLS12-381 public key, X || Y, that the node had until it
    /// was removed; see `ServiceNodeExitV2`.
    event ServiceNodeLiquidatedV2(
        uint64 indexed serviceNodeID,
        address initiator,
        uint256 ed25519Pubkey,
        bytes32[3] bls381Pubkey
    );

    /// @notice The owner loaded BLS12-381 public keys with `loadBLS381Pubkeys`.  The arguments are
    /// the call's arguments: `bls381Pubkeys[i]` was loaded for the node with Ed25519 public key
    /// `ed25519Pubkeys[i]`, in order, so the last of several entries for the same node is the one
    /// that took effect.  After the switch to BLS12-381 the call can only repeat keys that the
    /// nodes already have, so the event then reports keys that did not change.
    event BLS381PubkeysLoaded(uint256[] ed25519Pubkeys, bytes32[3][] bls381Pubkeys);

    /// @notice The contract switched permanently to BLS12-381 signatures.  `activateBLS381` emits
    /// this again each time it is called after the switch.
    /// @param totalNodes The number of nodes in the contract when the event was emitted, all of
    /// which have a BLS12-381 public key.
    event BLS381Activated(uint256 totalNodes);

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

    /// @notice A BN254 function was called after the switch to BLS12-381 signatures.
    error BLS381ModeActive();

    /// @notice A BLS12-381 function was called before the switch to BLS12-381 signatures.
    error BLS381ModeNotActive();

    /// @notice `loadBLS381Pubkeys` was given different numbers of Ed25519 and BLS12-381 keys.
    error BLS381PubkeysLengthMismatch(uint256 ed25519Count, uint256 bls381Count);

    /// @notice A BLS12-381 public key given to `loadBLS381Pubkeys` is not a point in G1's
    /// prime-order subgroup other than the point at infinity.
    /// @param ed25519Pubkey The Ed25519 public key of the node it was given for.
    error InvalidBLS381Pubkey(uint256 ed25519Pubkey);

    /// @notice `activateBLS381` was called while some nodes do not have a BLS12-381 public key.
    error BLS381PubkeysMissing(uint256 nodesWithKeys, uint256 totalNodes);

    /// @notice After the switch to BLS12-381, `loadBLS381Pubkeys` was given a key that differs
    /// from the key that the node has: keys cannot change after the switch.
    /// @param ed25519Pubkey The Ed25519 public key of the node the key was given for.
    error BLS381PubkeyMismatch(uint256 ed25519Pubkey);

    /// @notice No node in the contract has the given Ed25519 public key.
    error Ed25519PubkeyNotFound(uint256 ed25519Pubkey);

    /// @notice A BLS12-381 aggregate signature from the network is not valid.
    error InvalidBLS381Signature();

    /// @notice A BLS12-381 proof of possession of a public key is not valid.
    error InvalidBLS381ProofOfPossession();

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
    /// 2) Call `updateRewardsBalances` (or, before the switch to BLS12-381,
    ///    `updateRewardsBalance` for SESH alone) with their details and the
    ///    produced signature. This signature is verified and the user's
    ///    rewards balances are updated.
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
    ) external whenBN254 whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        if (recipientAddress == address(0)) {
            revert NullAddress();
        }

        if (recipients[recipientAddress].rewards >= recipientRewards) {
            revert RecipientRewardsTooLow();
        }

        validateSignatureOrRevert(ids, blsSignature, abi.encodePacked(rewardTag, recipientAddress, recipientRewards));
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
    ) external whenBN254 whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        _updateRewardsList(recipientAddress, balances);
        validateSignatureOrRevert(ids, blsSignature, abi.encodePacked(rewardsTag, recipientAddress, balances));
    }

    /// @notice Updates the rewards balances of a recipient in several tokens,
    /// after the switch to BLS12-381 signatures.  Calling this requires a
    /// BLS12-381 signature from the network.
    ///
    /// @param recipientAddress Address of the recipient to update.
    /// @param balances The lifetime rewards balances, as signed: per token, its
    /// address (20 bytes) and the balance (32 bytes, big-endian), in ascending
    /// token order.  None may be lower than the stored balance, and at least
    /// one must be higher.
    /// @param blsSignature 192 byte BLS12-381 aggregate signature, under the
    /// rewards tag, of the chain ID, this contract's address,
    /// `recipientAddress` and `balances`.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function updateRewardsBalances(
        address recipientAddress,
        bytes calldata balances,
        bytes32[6] calldata blsSignature,
        uint64[] memory ids
    ) external whenBLS381 whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        _updateRewardsList(recipientAddress, balances);
        bytes memory message = abi.encodePacked(block.chainid, address(this), recipientAddress, balances);
        _verifyBLS381OrRevert(ids, blsSignature, BLS381_REWARDS_TAG, message);
    }

    function _updateRewardsList(address recipientAddress, bytes calldata balances) private {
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
    ) external whenBN254 whenNotPaused whenStarted {
        _addBLSPublicKey(blsPubkey, blsSignature, serviceNodeParams, contributors, false);
    }

    /// @notice As `addBLSPublicKey`, staking `newTokenStakingRequirement` of `newToken`.
    function addBLSPublicKeyNewToken(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors
    ) external whenBN254 whenNotPaused whenStarted {
        _addBLSPublicKey(blsPubkey, blsSignature, serviceNodeParams, contributors, true);
    }

    function _addBLSPublicKey(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors,
        bool inNewToken
    ) private {
        (IERC20 token, uint256 requirement, Contributor[] memory stakers) =
            _registration(serviceNodeParams, contributors, inNewToken);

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
        address operator = stakers[0].staker.addr;
        _validateProofOfPossession(blsPubkey, blsSignature, operator, serviceNodeParams.serviceNodePubkey);

        (uint64 allocID, ServiceNode storage sn) = serviceNodeAdd(blsPubkey, serviceNodeParams.serviceNodePubkey);
        _initRegisteredServiceNode(allocID, sn, stakers, token, requirement, inNewToken);
        if (inNewToken)
            emit NewServiceNodeV3(allocID, msg.sender, blsPubkey, serviceNodeParams, stakers);
        else
            emit NewServiceNodeV2(allocID, msg.sender, blsPubkey, serviceNodeParams, stakers);
        SafeERC20.safeTransferFrom(token, msg.sender, address(this), requirement);
    }

    /// @notice Adds a node with a BLS12-381 public key to the list of service
    /// nodes, after the switch to BLS12-381 signatures.  Requires a proof of
    /// possession signature to prove that the registrant controls the key.
    ///
    /// @param blsPubkey 96 byte BLS12-381 public key for the service node.
    /// @param blsSignature 192 byte BLS12-381 proof of possession signature,
    /// under the registration tag, of the chain ID, this contract's address,
    /// `blsPubkey`, the operator's address and the Ed25519 public key.  The
    /// operator is the first contributor, or the caller if `contributors` is
    /// empty.
    /// @param serviceNodeParams The service node to add including the ed25519
    /// public key, the "v2" Ed25519 signature (of the Ed25519 public key
    /// followed by `blsPubkey`) that proves ownership of the private component
    /// of the public key and the desired fee the operator is charging.
    /// @param contributors Optional array of contributors for
    /// multi-contribution nodes, as for the BN254 `addBLSPublicKey`.
    ///
    /// Once `newToken` is set, only grandfathered nodes can stake SESH.
    function addBLSPublicKey(
        bytes32[3] calldata blsPubkey,
        bytes32[6] calldata blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors
    ) external whenBLS381 whenNotPaused whenStarted {
        _addBLS381PublicKey(blsPubkey, blsSignature, serviceNodeParams, contributors, false);
    }

    /// @notice As the BLS12-381 `addBLSPublicKey`, staking `newTokenStakingRequirement` of
    /// `newToken`.
    function addBLSPublicKeyNewToken(
        bytes32[3] calldata blsPubkey,
        bytes32[6] calldata blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors
    ) external whenBLS381 whenNotPaused whenStarted {
        _addBLS381PublicKey(blsPubkey, blsSignature, serviceNodeParams, contributors, true);
    }

    function _addBLS381PublicKey(
        bytes32[3] calldata blsPubkey,
        bytes32[6] calldata blsSignature,
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors,
        bool inNewToken
    ) private {
        (IERC20 token, uint256 requirement, Contributor[] memory stakers) =
            _registration(serviceNodeParams, contributors, inNewToken);
        uint256 ed25519Pubkey = serviceNodeParams.serviceNodePubkey;
        _validateBLS381ProofOfPossession(blsPubkey, blsSignature, stakers[0].staker.addr, ed25519Pubkey);

        (uint64 allocID, ServiceNode storage sn) = bls381ServiceNodeAdd(blsPubkey, ed25519Pubkey);
        _initRegisteredServiceNode(allocID, sn, stakers, token, requirement, inNewToken);
        emit NewServiceNodeV3(allocID, msg.sender, address(token), blsPubkey, serviceNodeParams, stakers);
        SafeERC20.safeTransferFrom(token, msg.sender, address(this), requirement);
    }

    /// @dev Checks a registration in the SESH lane or the `newToken` lane and returns that lane's
    /// token and staking requirement and the registration's contributors, which are the caller
    /// alone if `contributors` is empty.  Once `newToken` is set, a SESH registration uses up the
    /// node's grandfathering.
    function _registration(
        ServiceNodeParams memory serviceNodeParams,
        Contributor[] memory contributors,
        bool inNewToken
    ) private returns (IERC20 token, uint256 requirement, Contributor[] memory) {
        (token, requirement) = _lane(inNewToken);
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
            contributors    = new Contributor[](1);
            contributors[0] = Contributor(Staker(/*addr*/ msg.sender, /*beneficiary*/ msg.sender), requirement);
        }

        if (_isLegacy(inNewToken))
            _useGrandfathered(serviceNodeParams.serviceNodePubkey, contributors[0].staker.beneficiary);
        return (token, requirement, contributors);
    }

    /// @dev Records the stake of a newly registered node, whose operator is
    /// its first contributor.
    function _initRegisteredServiceNode(
        uint64 serviceNodeID,
        ServiceNode storage sn,
        Contributor[] memory contributors,
        IERC20 token,
        uint256 requirement,
        bool inNewToken
    ) private {
        sn.deposit                 = requirement;
        sn.operator                = contributors[0].staker.addr;
        uint256 contributorsLength = contributors.length;
        for (uint256 i = 0; i < contributorsLength; ) {
            sn.contributors.push(contributors[i]);
            unchecked { i += 1; }
        }
        if (inNewToken)
            stakedInNewToken[serviceNodeID] = true;
        totalStaked[token] += requirement;

        updateBLSNonSignerThreshold();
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
        if (!SignatureVerifier.verifyBN254(blsPubkey, blsSignature, encodedMessage, hashToG2Tag)) {
            revert InvalidBLSProofOfPossession();
        }
    }

    function validateProofOfPossession(
        BN256G1.G1Point memory blsPubkey,
        BLSSignatureParams memory blsSignature,
        address caller,
        uint256 serviceNodePubkey
    ) external whenBN254 {
        _validateProofOfPossession(blsPubkey, blsSignature, caller, serviceNodePubkey);
    }

    /// @notice Reverts unless `blsSignature` is a valid BLS12-381 proof of
    /// possession of `blsPubkey` for a registration with operator `caller` and
    /// Ed25519 public key `serviceNodePubkey`, as `addBLSPublicKey` requires.
    /// Only available after the switch to BLS12-381 signatures.
    function validateProofOfPossession(
        bytes32[3] calldata blsPubkey,
        bytes32[6] calldata blsSignature,
        address caller,
        uint256 serviceNodePubkey
    ) external view whenBLS381 {
        _validateBLS381ProofOfPossession(blsPubkey, blsSignature, caller, serviceNodePubkey);
    }

    function _validateBLS381ProofOfPossession(
        bytes32[3] calldata blsPubkey,
        bytes32[6] calldata blsSignature,
        address operator,
        uint256 serviceNodePubkey
    ) private view {
        bytes memory message = abi.encodePacked(block.chainid, address(this), blsPubkey, operator, serviceNodePubkey);
        if (!SignatureVerifier.verifyBLS381(blsPubkey, blsSignature, BLS381_REGISTRATION_TAG, message))
            revert InvalidBLS381ProofOfPossession();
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
        if (bls381Active)
            emit ServiceNodeExitRequestV2(serviceNodeID, caller, sn.ed25519Pubkey, _bls381Pubkeys[serviceNodeID]);
        else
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
    ) external whenBN254 whenNotPaused whenStarted hasEnoughSigners(ids.length) {

        (uint64 serviceNodeID,) = _validateBLSExitWithSignature(
            blsPubkey, timestamp, blsSignature, exitTag, ids);

        _exitBLSPublicKey(serviceNodeID, _serviceNodes[serviceNodeID].deposit, false);
    }

    /// @notice Exits a node using an aggregated BLS12-381 signature from the
    /// network, after the switch to BLS12-381 signatures.  This is the
    /// BLS12-381 counterpart of the BN254 `exitBLSPublicKeyWithSignature`.
    ///
    /// @param ed25519Pubkey The Ed25519 public key of the node to be exited.
    /// @param timestamp The signature creation time.
    /// @param blsSignature 192 byte BLS12-381 signature, under the exit tag,
    /// of the chain ID, this contract's address, `ed25519Pubkey` and
    /// `timestamp`.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function exitBLSPublicKeyWithSignature(
        uint256 ed25519Pubkey,
        uint256 timestamp,
        bytes32[6] calldata blsSignature,
        uint64[] memory ids
    ) external whenBLS381 whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        uint64 serviceNodeID = _validateBLS381ExitWithSignature(
            ed25519Pubkey, timestamp, blsSignature, BLS381_EXIT_TAG, ids);

        _exitBLSPublicKey(serviceNodeID, _serviceNodes[serviceNodeID].deposit, false);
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

        _exitBLSPublicKey(serviceNodeID, _serviceNodes[serviceNodeID].deposit, false);
    }

    /// @dev Internal function to exit a service node from the contract. This
    /// function updates the linked-list and mapping information for the specified
    /// `serviceNodeID`.
    ///
    /// @param serviceNodeID The ID of the service node to be exited.
    /// @param liquidated Whether the node is being liquidated, in which case
    /// the liquidation event is emitted before the exit event.  Both events
    /// are emitted here, after the removal, because the BLS12-381 versions
    /// carry the key that the removal reads from storage.
    function _exitBLSPublicKey(uint64 serviceNodeID, uint256 returnedAmount, bool liquidated) internal {
        ServiceNode storage sn          = _serviceNodes[serviceNodeID];
        BN256G1.G1Point memory pubkey   = sn.blsPubkey;
        uint256 ed25519Pubkey           = sn.ed25519Pubkey;
        bool inNewToken                 = stakedInNewToken[serviceNodeID];
        (IERC20 token, )                = _lane(inNewToken);
        totalStaked[token]             -= sn.deposit;

        if (!inNewToken && (sn.addedTimestamp < grandfatherCutoff || grandfathered[ed25519Pubkey].expiry == STAKED))
            grandfathered[ed25519Pubkey] = Grandfathered(sn.contributors[0].staker.beneficiary,
                                                         uint64(block.timestamp + grandfatherWindow));
        delete stakedInNewToken[serviceNodeID];

        bytes32[3] memory bls381Pubkey  = serviceNodeDelete(serviceNodeID);

        updateBLSNonSignerThreshold();
        if (bls381Active) {
            if (liquidated)
                emit ServiceNodeLiquidatedV2(serviceNodeID, msg.sender, ed25519Pubkey, bls381Pubkey);
            emit ServiceNodeExitV2(serviceNodeID, msg.sender, returnedAmount, ed25519Pubkey, bls381Pubkey);
        } else {
            if (liquidated)
                emit ServiceNodeLiquidated(serviceNodeID, msg.sender, pubkey);
            emit ServiceNodeExit(serviceNodeID, msg.sender, returnedAmount, pubkey);
        }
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

        validateSignatureOrRevert(ids, blsSignature, abi.encodePacked(signatureTag, blsPubkey.X, blsPubkey.Y, timestamp));
    }

    /// @dev The BLS12-381 counterpart of `_validateBLSExitWithSignature`.
    ///
    /// @return serviceNodeID the ID of the service node with `ed25519Pubkey`
    function _validateBLS381ExitWithSignature(
        uint256 ed25519Pubkey,
        uint256 timestamp,
        bytes32[6] calldata blsSignature,
        bytes memory signatureTag,
        uint64[] memory ids
    ) private returns (uint64 serviceNodeID) {
        serviceNodeID = ed25519ToServiceNodeID[ed25519Pubkey];
        if (serviceNodeID == LIST_SENTINEL)
            revert Ed25519PubkeyNotFound(ed25519Pubkey);
        if (signatureTimestampHasExpired(timestamp))
            revert SignatureExpired(serviceNodeID, timestamp, block.timestamp);

        uint256 addedTimestamp = _serviceNodes[serviceNodeID].addedTimestamp;
        if (block.timestamp < addedTimestamp + minimumExitAge())
            revert ExitTooEarly(serviceNodeID, addedTimestamp, block.timestamp);

        bytes memory message = abi.encodePacked(block.chainid, address(this), ed25519Pubkey, timestamp);
        _verifyBLS381OrRevert(ids, blsSignature, signatureTag, message);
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
    ) external whenBN254 whenNotPaused whenStarted hasEnoughSigners(ids.length) {

        (uint64 serviceNodeID,) = _validateBLSExitWithSignature(
            blsPubkey, timestamp, blsSignature, liquidateTag, ids);

        _liquidate(serviceNodeID);
    }

    /// @notice Exits a node by liquidating it, rewarding the caller, after the
    /// switch to BLS12-381 signatures.  This is the BLS12-381 counterpart of
    /// the BN254 `liquidateBLSPublicKeyWithSignature`.
    ///
    /// @param ed25519Pubkey The Ed25519 public key of the node to be
    /// liquidated.
    /// @param timestamp The signature creation time.
    /// @param blsSignature 192 byte BLS12-381 signature, under the liquidation
    /// tag, of the chain ID, this contract's address, `ed25519Pubkey` and
    /// `timestamp`.
    /// @param ids Array of service node IDs that didn't sign the signature
    /// and are to be excluded from verification.
    function liquidateBLSPublicKeyWithSignature(
        uint256 ed25519Pubkey,
        uint256 timestamp,
        bytes32[6] calldata blsSignature,
        uint64[] memory ids
    ) external whenBLS381 whenNotPaused whenStarted hasEnoughSigners(ids.length) {
        uint64 serviceNodeID = _validateBLS381ExitWithSignature(
            ed25519Pubkey, timestamp, blsSignature, BLS381_LIQUIDATE_TAG, ids);

        _liquidate(serviceNodeID);
    }

    /// @dev Removes a node whose liquidation has been approved, paying the
    /// liquidator and the pool their shares of the penalty.
    function _liquidate(uint64 serviceNodeID) private {
        ServiceNode storage node = _serviceNodes[serviceNodeID];
        uint256 deposit          = node.deposit;
        uint256 operatorStake    = node.contributors[0].stakedAmount;
        bool inNewToken          = stakedInNewToken[serviceNodeID];
        bool legacy              = _isLegacy(inNewToken);
        // NOTE: Once `newToken` is set every penalty is `newToken`'s.  A legacy SESH node is slashed the
        // SESH that `seshSwap` turns into it (at the rate it previews for 1e36, rounded up), and that SESH
        // is swapped before paying out.
        (IERC20 token, uint256 requirement) = _lane(inNewToken || legacy);
        (uint256 liquidatorAmount, uint256 poolAmount) = _penalty(requirement);
        uint256 slashed = liquidatorAmount + poolAmount;
        if (legacy)
            slashed = Math.ceilDiv(slashed * 1e36, seshSwap.previewRedeem(1e36));
        bool capped = slashed > operatorStake;
        if (capped)
            slashed = operatorStake;

        _exitBLSPublicKey(serviceNodeID, deposit - slashed, true);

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
    function seedPublicKeyList(SeedServiceNode[] calldata nodes) external onlyOwner whenBN254 {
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

        (id, sn) = serviceNodeInsert(ed25519Pubkey);
        sn.blsPubkey = blsPubkey;

        // NOTE: Create mapping from <BLS Key> -> <SN Linked List Index>
        serviceNodeIDs[blsPubkeyBytes] = id;

        if (totalNodes == 1) {
            _aggregatePubkey = blsPubkey;
        } else {
            _aggregatePubkey = BN256G1.add(_aggregatePubkey, blsPubkey);
        }
    }

    /// @notice Add a service node with the specified BLS12-381 public key to
    /// the service node list.  EVM revert if the service node already exists.
    ///
    /// @dev `blsPubkey` must be a valid key in the sense of
    /// `BLS12381.isValidPubkey`, which a successful proof of possession
    /// check guarantees.
    ///
    /// @return id The ID allocated for the service node and a pointer to its storage (equivalent to
    /// `_serviceNodes[id]`).
    function bls381ServiceNodeAdd(bytes32[3] calldata blsPubkey, uint256 ed25519Pubkey) private returns (uint64 id, ServiceNode storage sn) {
        if (ed25519Pubkey == 0)
            revert NullEd25519Pubkey();

        (id, sn) = serviceNodeInsert(ed25519Pubkey);
        _bls381Pubkeys[id]     = blsPubkey;
        _bls381AggregatePubkey = BLS12381.add(_bls381AggregatePubkey, blsPubkey);
        bls381KeyCount        += 1;
    }

    /// @dev Adds a service node with the given Ed25519 public key to the end
    /// of the service node list, leaving its BLS keys to the caller.
    ///
    /// @return id The ID allocated for the service node and a pointer to its storage (equivalent to
    /// `_serviceNodes[id]`).
    function serviceNodeInsert(uint256 ed25519Pubkey) private returns (uint64 id, ServiceNode storage sn) {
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
        sn.addedTimestamp            = block.timestamp;
        sn.ed25519Pubkey             = ed25519Pubkey;

        // NOTE: Update key mappings
        ed25519ToServiceNodeID[ed25519Pubkey] = id;
    }

    /// @notice Delete the node with `nodeID`
    /// @param nodeID The ID of the node to delete
    /// @return bls381Pubkey The node's BLS12-381 public key, or zeros if it
    /// had none
    function serviceNodeDelete(uint64 nodeID) internal returns (bytes32[3] memory bls381Pubkey) {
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

        // NOTE: Update aggregate BLS key.  The BN254 aggregate is no longer
        // used once the contract has switched to BLS12-381, and nodes added
        // after the switch do not have a BN254 key.
        if (!bls381Active)
            _aggregatePubkey = BN256G1.add(_aggregatePubkey, BN256G1.negate(node.blsPubkey));
        bls381Pubkey = removeBLS381Pubkey(nodeID);

        // NOTE: Retrieve node keys
        bytes  memory blsPubkeyBytes = BN256G1.getKeyForG1Point(node.blsPubkey);

        // NOTE: Delete mappings
        delete ed25519ToServiceNodeID[node.ed25519Pubkey];
        delete serviceNodeIDs[blsPubkeyBytes];

        // NOTE: Delete node from EVM storage
        delete _serviceNodes[nodeID];

        totalNodes -= 1;
    }

    /// @dev Removes the BLS12-381 public key, if any, of node `nodeID` from
    /// the node and from the aggregate, and returns it.
    function removeBLS381Pubkey(uint64 nodeID) private returns (bytes32[3] memory pubkey) {
        pubkey = _bls381Pubkeys[nodeID];
        if (BLS12381.isInfinity(pubkey))
            return pubkey;
        _bls381AggregatePubkey = BLS12381.subtract(_bls381AggregatePubkey, pubkey);
        bls381KeyCount        -= 1;
        delete _bls381Pubkeys[nodeID];
    }

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                        Governance                        //
    //                                                          //
    //////////////////////////////////////////////////////////////

    /// @notice Publically allow anyone to recalculate the total nodes and
    /// aggregate public key in the smart contract.  Before the switch to
    /// BLS12-381 signatures this recalculates the BN254 aggregate; after it,
    /// it recalculates the BLS12-381 aggregate and `bls381KeyCount`.
    ///
    /// @dev Before the switch, the BLS12-381 aggregate and key count are left
    /// alone: every change to the node list or to a node's BLS12-381 key
    /// updates them, and this function does not change either.
    function rederiveTotalNodesAndAggregatePubkey() public {
        if (bls381Active) {
            rederiveBLS381();
            return;
        }
        totalNodes = 0;
        // The loop below assigns the aggregate only if there is a node, so an empty list must leave
        // it as the point at infinity.
        delete _aggregatePubkey;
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

    function rederiveBLS381() private {
        uint256 nodeCount = 0;
        uint256 keyCount  = 0;
        bytes32[3] memory aggregate;
        for (uint64 id = _serviceNodes[LIST_SENTINEL].next; id != LIST_SENTINEL; id = _serviceNodes[id].next) {
            bytes32[3] memory pubkey = _bls381Pubkeys[id];
            if (!BLS12381.isInfinity(pubkey)) {
                aggregate = BLS12381.add(aggregate, pubkey);
                keyCount += 1;
            }
            nodeCount += 1;
        }
        totalNodes             = nodeCount;
        bls381KeyCount         = keyCount;
        _bls381AggregatePubkey = aggregate;
    }

    /// @notice Loads BLS12-381 public keys for nodes, in preparation for
    /// `activateBLS381`.  Only the owner may call this, and only while the
    /// contract is paused.  Loading a key for a node that already has one
    /// replaces it, and loading the key that a node already has leaves the
    /// node unchanged but still emits it in the event, which the network
    /// treats as a confirmation of the key.  Keys are not proven by a proof of
    /// possession: the owner vouches for them.
    ///
    /// After the switch to BLS12-381 this changes nothing: every key given
    /// must be the key that the node already has, or the call reverts with
    /// `BLS381PubkeyMismatch`, and the call only emits the event again, so that
    /// an event that the network missed can be repeated.
    ///
    /// @param ed25519Pubkeys The Ed25519 public keys of the nodes.
    /// @param bls381Pubkeys The 96 byte BLS12-381 public keys, one for each
    /// node in `ed25519Pubkeys`.  Each must be a point in G1's prime-order
    /// subgroup other than the point at infinity.
    function loadBLS381Pubkeys(uint256[] calldata ed25519Pubkeys, bytes32[3][] calldata bls381Pubkeys)
        external onlyOwner whenPaused {
        uint256 count = ed25519Pubkeys.length;
        if (bls381Pubkeys.length != count)
            revert BLS381PubkeysLengthMismatch(count, bls381Pubkeys.length);

        bool active = bls381Active;
        bytes32[3] memory aggregate;
        uint256 keyCount;
        if (!active) {
            aggregate = _bls381AggregatePubkey;
            keyCount  = bls381KeyCount;
        }
        for (uint256 i = 0; i < count; ) {
            uint256 ed25519Pubkey = ed25519Pubkeys[i];
            uint64 serviceNodeID  = ed25519ToServiceNodeID[ed25519Pubkey];
            if (serviceNodeID == LIST_SENTINEL)
                revert Ed25519PubkeyNotFound(ed25519Pubkey);

            bytes32[3] memory pubkey   = bls381Pubkeys[i];
            bytes32[3] storage stored  = _bls381Pubkeys[serviceNodeID];
            bytes32[3] memory previous = stored;
            bool unchanged = previous[0] == pubkey[0] && previous[1] == pubkey[1] && previous[2] == pubkey[2];
            if (active) {
                // Every stored key is valid, so a key equal to the stored one needs no validation.
                if (!unchanged)
                    revert BLS381PubkeyMismatch(ed25519Pubkey);
            } else {
                if (!BLS12381.isValidPubkey(pubkey))
                    revert InvalidBLS381Pubkey(ed25519Pubkey);
                if (!unchanged) {
                    if (BLS12381.isInfinity(previous))
                        keyCount += 1;
                    else
                        aggregate = BLS12381.subtract(aggregate, previous);
                    aggregate = BLS12381.add(aggregate, pubkey);
                    stored[0] = pubkey[0];
                    stored[1] = pubkey[1];
                    stored[2] = pubkey[2];
                }
            }
            unchecked { i += 1; }
        }
        if (!active) {
            _bls381AggregatePubkey = aggregate;
            bls381KeyCount         = keyCount;
        }

        emit BLS381PubkeysLoaded(ed25519Pubkeys, bls381Pubkeys);
    }

    /// @notice Switches the contract permanently from BN254 to BLS12-381
    /// signatures.  Only the owner may call this, only while the contract is
    /// paused, and only once every node in the contract has a BLS12-381 public
    /// key loaded by `loadBLS381Pubkeys`.
    ///
    /// After the switch this changes nothing and only emits `BLS381Activated`
    /// again, with the current number of nodes, so that an event that the
    /// network missed can be repeated.
    function activateBLS381() external onlyOwner whenPaused {
        if (!bls381Active) {
            if (bls381KeyCount != totalNodes)
                revert BLS381PubkeysMissing(bls381KeyCount, totalNodes);
            bls381Active = true;
        }
        emit BLS381Activated(totalNodes);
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

    /// @notice Validate the signature of `message` by negating the list of
    /// non-signers from the aggregate BLS public key stored on the smart
    /// contract.
    ///
    /// This function reverts if the signature can not be verified against
    /// `message`.
    ///
    /// @dev This is internal to allow overriding in tests to bypass the BLS check.
    function validateSignatureOrRevert(
        uint64[] memory listOfNonSigners,
        BLSSignatureParams memory blsSignature,
        bytes memory message
    ) internal virtual {
        BN256G1.G1Point memory blsPubkey;
        uint256 listOfNonSignersLength = listOfNonSigners.length;
        for (uint256 i = 0; i < listOfNonSignersLength; ) {
            uint64 serviceNodeID = listOfNonSigners[i];
            blsPubkey = BN256G1.add(blsPubkey, _serviceNodes[serviceNodeID].blsPubkey);
            unchecked { i += 1; }
        }

        blsPubkey = BN256G1.add(_aggregatePubkey, BN256G1.negate(blsPubkey));
        if (!SignatureVerifier.verifyBN254(blsPubkey, blsSignature, message, hashToG2Tag)) {
            revert InvalidBLSSignature(blsPubkey);
        }
    }

    /// @notice Validate a BLS12-381 aggregate signature of `message` under the
    /// domain separation tag `tag` against the aggregate public key of the
    /// nodes other than `listOfNonSigners`.
    ///
    /// This function reverts if the signature can not be verified.
    function _verifyBLS381OrRevert(
        uint64[] memory listOfNonSigners,
        bytes32[6] calldata blsSignature,
        bytes memory tag,
        bytes memory message
    ) private view {
        bytes32[3] memory nonSigners;
        uint256 listOfNonSignersLength = listOfNonSigners.length;
        for (uint256 i = 0; i < listOfNonSignersLength; ) {
            nonSigners = BLS12381.add(nonSigners, _bls381Pubkeys[listOfNonSigners[i]]);
            unchecked { i += 1; }
        }

        bytes32[3] memory signers = BLS12381.subtract(_bls381AggregatePubkey, nonSigners);
        if (!SignatureVerifier.verifyBLS381(signers, blsSignature, tag, message))
            revert InvalidBLS381Signature();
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

    /// @notice Getter function for the aggregatePubkey.  Reverts after the
    /// switch to BLS12-381 signatures, when the BN254 aggregate is no longer
    /// maintained.
    function aggregatePubkey() external view whenBN254 returns (BN256G1.G1Point memory) {
        return _aggregatePubkey;
    }

    /// @notice Getter for obtaining all registered service node unique ids + pubkeys at once.
    /// Reverts after the switch to BLS12-381 signatures: see `allServiceNodeIDsV2`.
    /// @return ids an array of unique ids; and pubkeys an array of the same length of ids of associated pubkeys
    function allServiceNodeIDs() external view whenBN254 returns (uint64[] memory ids, BN256G1.G1Point[] memory pubkeys) {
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

    /// @notice Getter for all registered service node IDs with their Ed25519
    /// and BLS12-381 public keys.  A node without a BLS12-381 public key has
    /// all zeros in `bls381Pubkeys`, which can only happen before the switch
    /// to BLS12-381 signatures.
    /// @return ids The node IDs, in list order.
    /// @return ed25519Pubkeys The Ed25519 public key of each node in `ids`.
    /// @return bls381Pubkeys The 96 byte BLS12-381 public key of each node in
    /// `ids`.
    function allServiceNodeIDsV2() external view returns (
        uint64[] memory ids,
        uint256[] memory ed25519Pubkeys,
        bytes32[3][] memory bls381Pubkeys
    ) {
        ids            = new uint64[](totalNodes);
        ed25519Pubkeys = new uint256[](totalNodes);
        bls381Pubkeys  = new bytes32[3][](totalNodes);

        uint64 currentNode = _serviceNodes[LIST_SENTINEL].next;
        for (uint256 i = 0; currentNode != LIST_SENTINEL; ) {
            ServiceNode storage sn = _serviceNodes[currentNode];
            ids[i]                 = currentNode;
            ed25519Pubkeys[i]      = sn.ed25519Pubkey;
            bls381Pubkeys[i]       = _bls381Pubkeys[currentNode];
            currentNode            = sn.next;
            unchecked { i += 1; }
        }
    }

    /// @notice Getter for the sum of the BLS12-381 public keys of the nodes in
    /// the contract that have one, as 96 bytes X || Y; all zeros if there are
    /// none.
    function bls381AggregatePubkey() external view returns (bytes32[3] memory) {
        return _bls381AggregatePubkey;
    }

    /// @notice Getter for the 96 byte BLS12-381 public key of a node; all
    /// zeros if the node does not exist or does not have one.
    function bls381Pubkey(uint64 serviceNodeID) external view returns (bytes32[3] memory) {
        return _bls381Pubkeys[serviceNodeID];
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
