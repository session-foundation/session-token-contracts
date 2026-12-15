// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.26;

import "../interfaces/IServiceNodeRewards.sol";
import "../interfaces/IRewardRatePool.sol";
import "../interfaces/ITokenSwap.sol";
import "../ServiceNodeRewards.sol";
import "./BLS12381.sol";
import "./Pairing.sol";

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

/// @title Signature verification and the node list of the service node rewards contract
/// @notice An externally linked library that holds code of the rewards contract that would not
/// fit in the contract itself, which would otherwise exceed the maximum contract size:
///
/// - the verification of BN254 and BLS12-381 signatures, with all of the hashing and pairing code
///   that it uses;
/// - the node list: every operation that adds a node, removes one, records its request to leave
///   or pays out its liquidation.
///
/// The rewards contract runs every check that authorises an operation, such as a proof of
/// possession or a signature from the network, before it calls the library.  The node list
/// functions run in the rewards contract's storage, through DELEGATECALL, and reach its state
/// variables through `RewardsStorage`.  The events and errors that they raise are those that
/// `ServiceNodeRewards` declares.
library ServiceNodeRewardsLib {
    using SafeERC20 for IERC20;

    /// @notice The state variables of `ServiceNodeRewards`, with the names, types and order that
    /// the contract declares them in, so that each member has the storage slot of the variable of
    /// the same name.  The node list functions reach the contract's state through this struct at
    /// slot 0.
    ///
    /// This struct and the contract's declarations must change together: a variable added to,
    /// removed from or moved in either one must be added, removed or moved in the other in the
    /// same way.  test/unit-js/StorageLayoutTest.js compares the compiler's storage layouts of the
    /// two and fails on any difference.
    struct RewardsStorage {
        bool isStarted;
        IERC20 designatedToken;
        IRewardRatePool foundationPool;
        uint64 nextServiceNodeID;
        uint256 totalNodes;
        uint256 blsNonSignerThreshold;
        uint256 blsNonSignerThresholdMax;
        uint256 signatureExpiry;
        bytes32 proofOfPossessionTag;
        bytes32 rewardTag;
        bytes32 exitTag;
        bytes32 liquidateTag;
        bytes32 hashToG2Tag;
        uint256 stakingRequirement;
        uint256 maxContributors;
        uint256 liquidatorRewardRatio;
        uint256 poolShareOfLiquidationRatio;
        uint256 recipientRatio;
        mapping(uint64 => IServiceNodeRewards.ServiceNode) _serviceNodes;
        mapping(address => IServiceNodeRewards.Recipient) recipients;
        mapping(bytes blsPubkey => uint64 serviceNodeID) serviceNodeIDs;
        BN256G1.G1Point _aggregatePubkey;
        uint256 lastHeightPubkeyWasAggregated;
        uint256 numPubkeyAggregationsForHeight;
        uint256 _v1ClaimThreshold;
        uint256 claimCycle;
        uint256 _v1CurrentClaimTotal;
        uint256 _v1CurrentClaimCycle;
        mapping(uint256 ed25519Pubkey => uint64 serviceNodeID) ed25519ToServiceNodeID;
        IERC20 newToken;
        uint256 newTokenStakingRequirement;
        mapping(uint64 serviceNodeID => bool) stakedInNewToken;
        mapping(IERC20 token => uint256 amount) totalStaked;
        mapping(address recipient => mapping(IERC20 token => IServiceNodeRewards.Recipient)) _tokenRecipients;
        mapping(IERC20 token => ServiceNodeRewards.ClaimLimit) claimLimits;
        bytes32 rewardsTag;
        uint256 lastPoolReleaseTrigger;
        uint256 grandfatherCutoff;
        uint256 grandfatherWindow;
        mapping(uint256 ed25519Pubkey => ServiceNodeRewards.Grandfathered) grandfathered;
        ITokenSwap seshSwap;
        bool bls381Active;
        uint256 bls381KeyCount;
        bytes32[3] _bls381AggregatePubkey;
        mapping(uint64 serviceNodeID => bytes32[3] pubkey) _bls381Pubkeys;
        mapping(bytes32 pubkeyHash => uint64 serviceNodeID) _bls381PubkeyIDs;
    }

    /// @notice The `expiry` of a grandfathered node while the node is staked.
    uint64 internal constant STAKED = type(uint64).max;

    // These are the values of the rewards contract's public constants of the same names.
    uint64 internal constant LIST_SENTINEL = 0;
    uint256 internal constant MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND = 20;
    uint256 internal constant MIN_TIME_BEFORE_REPEATED_LEAVE_REQUEST = 1 hours;
    // A small contributor is one who contributes less than 1/DIVISOR of the total; such a
    // contributor may not initiate a leave request within the initial LEAVE_DELAY:
    uint256 internal constant SMALL_CONTRIBUTOR_LEAVE_DELAY = 30 days;
    uint256 internal constant SMALL_CONTRIBUTOR_DIVISOR = 4;
    uint16  internal constant MAX_FEE = 10000;

    /// @notice Returns whether `signature` is a valid BN254 signature of `message` by `pubkey`,
    /// with `message` hashed to G2 under `hashToG2Tag`.  This is the check that the rewards contract
    /// applies both to a proof of possession and to an aggregate signature from the network.  A
    /// signature that is the point at infinity is not valid, and neither is any signature for a
    /// public key that is the point at infinity.
    /// @dev Reverts with "Invalid Signature" if the pairing precompile fails.
    function verifyBN254(
        BN256G1.G1Point memory pubkey,
        IServiceNodeRewards.BLSSignatureParams memory signature,
        bytes memory message,
        bytes32 hashToG2Tag
    ) public returns (bool) {
        // The pairing check holds for an infinite signature of any message by an infinite key, which
        // is the aggregate key of a contract with no nodes.
        if ((pubkey.X | pubkey.Y) == 0) return false;
        if ((signature.sigs0 | signature.sigs1 | signature.sigs2 | signature.sigs3) == 0) return false;
        BN256G2.G2Point memory messagePoint = BN256G2.hashToG2(message, hashToG2Tag);
        BN256G2.G2Point memory signaturePoint = BN256G2.G2Point(
            [signature.sigs1, signature.sigs0],
            [signature.sigs3, signature.sigs2]
        );
        return Pairing.pairing2(BN256G1.P1(), signaturePoint, BN256G1.negate(pubkey), messagePoint);
    }

    /// @notice Returns whether `signature` is a valid BLS12-381 signature of `message` by `pubkey`
    /// under the domain separation tag `dst`; see `BLS12381.verify`.
    function verifyBLS381(
        bytes32[3] memory pubkey,
        bytes32[6] calldata signature,
        bytes memory dst,
        bytes memory message
    ) public view returns (bool) {
        return BLS12381.verify(pubkey, signature, dst, message);
    }

    //////////////////////////////////////////////////////////////
    //                                                          //
    //                       The node list                      //
    //                                                          //
    //////////////////////////////////////////////////////////////

    function _storage() private pure returns (RewardsStorage storage s) {
        assembly { s.slot := 0 }
    }

    /// @notice Checks a registration of a node with the BN254 key `blsPubkey` in the SESH lane, as
    /// `checkRegistration` does, and that no node has that key, and returns the registration's
    /// contributors.  The rewards contract calls this before it checks the proof of possession, and
    /// then calls `addBN254Node`.
    function checkBN254Registration(
        BN256G1.G1Point memory blsPubkey,
        IServiceNodeRewards.ServiceNodeParams memory serviceNodeParams,
        IServiceNodeRewards.Contributor[] memory contributors
    ) public returns (IServiceNodeRewards.Contributor[] memory stakers) {
        RewardsStorage storage s = _storage();
        stakers = _registration(s, serviceNodeParams, contributors, false);

        uint64 serviceNodeID = s.serviceNodeIDs[BN256G1.getKeyForG1Point(blsPubkey)];
        if (serviceNodeID != 0)
            revert ServiceNodeRewards.BLSPubkeyAlreadyExists(serviceNodeID);
    }

    /// @notice Checks a registration in the SESH lane or, if `inNewToken`, the `newToken` lane, and
    /// returns its contributors, which are the caller alone if `contributors` is empty.  Once
    /// `newToken` is set, a SESH registration uses up the node's grandfathering.  The rewards
    /// contract calls this before it checks the proof of possession, and then calls
    /// `addBLS381Node`.
    function checkRegistration(
        IServiceNodeRewards.ServiceNodeParams memory serviceNodeParams,
        IServiceNodeRewards.Contributor[] memory contributors,
        bool inNewToken
    ) public returns (IServiceNodeRewards.Contributor[] memory stakers) {
        stakers = _registration(_storage(), serviceNodeParams, contributors, inNewToken);
    }

    /// @notice Adds a node with the BN254 key `blsPubkey`, staked in SESH by the caller for
    /// `stakers`, the contributors that `checkBN254Registration` returned.
    function addBN254Node(
        BN256G1.G1Point memory blsPubkey,
        IServiceNodeRewards.ServiceNodeParams memory serviceNodeParams,
        IServiceNodeRewards.Contributor[] memory stakers
    ) public {
        RewardsStorage storage s = _storage();
        (IERC20 token, uint256 requirement) = _lane(s, false);
        (uint64 allocID, IServiceNodeRewards.ServiceNode storage sn) =
            _serviceNodeAdd(s, blsPubkey, serviceNodeParams.serviceNodePubkey);
        _initRegisteredServiceNode(s, allocID, sn, stakers, token, requirement, false);
        emit ServiceNodeRewards.NewServiceNodeV2(allocID, msg.sender, blsPubkey, serviceNodeParams, stakers);
        SafeERC20.safeTransferFrom(token, msg.sender, address(this), requirement);
    }

    /// @notice Adds a node with the BLS12-381 key `blsPubkey`, staked by the caller in SESH or, if
    /// `inNewToken`, in `newToken`, for `stakers`, the contributors that `checkRegistration`
    /// returned.  `blsPubkey` must be a valid key in the sense of `BLS12381.isValidPubkey`, which a
    /// successful proof of possession check guarantees.
    function addBLS381Node(
        bytes32[3] calldata blsPubkey,
        IServiceNodeRewards.ServiceNodeParams memory serviceNodeParams,
        IServiceNodeRewards.Contributor[] memory stakers,
        bool inNewToken
    ) public {
        RewardsStorage storage s = _storage();
        (IERC20 token, uint256 requirement) = _lane(s, inNewToken);
        (uint64 allocID, IServiceNodeRewards.ServiceNode storage sn) =
            _bls381ServiceNodeAdd(s, blsPubkey, serviceNodeParams.serviceNodePubkey);
        _initRegisteredServiceNode(s, allocID, sn, stakers, token, requirement, inNewToken);
        emit ServiceNodeRewards.NewServiceNodeV3(allocID, msg.sender, address(token), blsPubkey, serviceNodeParams, stakers);
        SafeERC20.safeTransferFrom(token, msg.sender, address(this), requirement);
    }

    /// @notice Records a request by `caller`, a contributor of the node `serviceNodeID`, for the
    /// node to leave the network, and emits the event that tells the network.
    function initiateExit(uint64 serviceNodeID, address caller) public {
        RewardsStorage storage s   = _storage();
        bool isContributor         = false;
        bool isSmall               = false; // "small" means less than 25% of the SN total stake

        IServiceNodeRewards.ServiceNode storage sn = s._serviceNodes[serviceNodeID];
        uint256 contributorsLength = sn.contributors.length;
        for (uint256 i = 0; i < contributorsLength; ) {
            IServiceNodeRewards.Contributor storage contributor = sn.contributors[i];
            if (contributor.staker.addr == caller) {
                isContributor = true;
                isSmall       = (SMALL_CONTRIBUTOR_DIVISOR * contributor.stakedAmount) < sn.deposit;
                break;
            }
            unchecked { i += 1; }
        }

        if (!isContributor)
            revert ServiceNodeRewards.CallerNotContributor(serviceNodeID, caller);

        if (sn.leaveRequestTimestamp == 0) {
            if (isSmall && block.timestamp < sn.addedTimestamp + SMALL_CONTRIBUTOR_LEAVE_DELAY)
                revert ServiceNodeRewards.SmallContributorLeaveTooEarly(serviceNodeID, caller);
            sn.leaveRequestTimestamp = block.timestamp;
        } else {
            // Otherwise this node is already unlocking, but we allow a repeated call to reissue the
            // event (in case the original did not get properly handled by the oxen chain for some
            // reason).
            uint256 endTimestamp = sn.latestLeaveRequestTimestamp + MIN_TIME_BEFORE_REPEATED_LEAVE_REQUEST;
            if (block.timestamp < endTimestamp)
                revert ServiceNodeRewards.LeaveRequestTooEarly(serviceNodeID, endTimestamp, block.timestamp);
        }

        sn.latestLeaveRequestTimestamp = block.timestamp;
        if (s.bls381Active)
            emit ServiceNodeRewards.ServiceNodeExitRequestV2(serviceNodeID, caller, sn.ed25519Pubkey, s._bls381Pubkeys[serviceNodeID]);
        else
            emit ServiceNodeRewards.ServiceNodeExitRequest(serviceNodeID, caller, sn.blsPubkey);
    }

    /// @notice Removes the node `serviceNodeID` from the list, for an exit or, if `liquidated`, a
    /// liquidation, and emits the events that tell the network, which returns `returnedAmount` of
    /// the node's stake to its contributors.
    function exitNode(uint64 serviceNodeID, uint256 returnedAmount, bool liquidated) public {
        _exitNode(_storage(), serviceNodeID, returnedAmount, liquidated);
    }

    /// @notice Removes the node `serviceNodeID`, whose liquidation has been approved, from the list,
    /// and pays the caller and the pool their shares of the penalty.
    function liquidate(uint64 serviceNodeID) public {
        RewardsStorage storage s = _storage();
        IServiceNodeRewards.ServiceNode storage node = s._serviceNodes[serviceNodeID];
        uint256 deposit          = node.deposit;
        uint256 operatorStake    = node.contributors[0].stakedAmount;
        bool inNewToken          = s.stakedInNewToken[serviceNodeID];
        bool legacy              = _isLegacy(s, inNewToken);
        // NOTE: Once `newToken` is set every penalty is `newToken`'s.  A legacy SESH node is slashed the
        // SESH that `seshSwap` turns into it (at the rate it previews for 1e36, rounded up), and that SESH
        // is swapped before paying out.
        (IERC20 token, uint256 requirement) = _lane(s, inNewToken || legacy);
        (uint256 liquidatorAmount, uint256 poolAmount) = _penalty(s, requirement);
        uint256 slashed = liquidatorAmount + poolAmount;
        if (legacy)
            slashed = Math.ceilDiv(slashed * 1e36, s.seshSwap.previewRedeem(1e36));
        bool capped = slashed > operatorStake;
        if (capped)
            slashed = operatorStake;

        _exitNode(s, serviceNodeID, deposit - slashed, true);

        uint256 proceeds = slashed;
        if (legacy && slashed > 0) {
            // NOTE: Pays out only the rise in the free `newToken` balance, never other funds, so a swap
            // paying another token adds nothing to pay out
            uint256 held = freeBalance(s.totalStaked, token);
            SafeERC20.forceApprove(s.designatedToken, address(s.seshSwap), slashed);
            s.seshSwap.redeemTo(slashed, address(this));
            proceeds = freeBalance(s.totalStaked, token) - held;
        }
        if (capped)
            liquidatorAmount = (proceeds * s.liquidatorRewardRatio) / (s.liquidatorRewardRatio + s.poolShareOfLiquidationRatio);
        poolAmount = proceeds - liquidatorAmount;

        if (liquidatorAmount > 0) SafeERC20.safeTransfer(token, msg.sender, liquidatorAmount);
        if (poolAmount > 0) {
            SafeERC20.forceApprove(token, address(s.foundationPool), poolAmount);
            s.foundationPool.deposit(token, poolAmount);
        }
    }

    /// @notice Returns the contract's balance of `token` that does not back stakes, given the
    /// stakes that `totalStaked` records.
    function freeBalance(mapping(IERC20 => uint256) storage totalStaked, IERC20 token) internal view returns (uint256) {
        uint256 balance = token.balanceOf(address(this));
        uint256 staked  = totalStaked[token];
        return balance > staked ? balance - staked : 0;
    }

    /// @notice Returns the maximum number of pubkey aggregations permitted in one block when the
    /// network has `totalNodes` nodes: the larger of 2 percent of the network and
    /// `MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND`.
    function maxPermittedPubkeyAggregations(uint256 totalNodes) internal pure returns (uint256 result) {
        uint256 twoPercentOfTotalNodes = totalNodes * 2 / 100;
        result = twoPercentOfTotalNodes > MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND
                                        ? twoPercentOfTotalNodes
                                        : MAX_PERMITTED_PUBKEY_AGGREGATIONS_LOWER_BOUND;
    }

    function _registration(
        RewardsStorage storage s,
        IServiceNodeRewards.ServiceNodeParams memory serviceNodeParams,
        IServiceNodeRewards.Contributor[] memory contributors,
        bool inNewToken
    ) private returns (IServiceNodeRewards.Contributor[] memory) {
        (, uint256 requirement) = _lane(s, inNewToken);
        uint256 contributorsLength = contributors.length;
        if (requirement == 0)
            revert ServiceNodeRewards.PositiveNumberRequirement();
        if (contributorsLength > s.maxContributors)
            revert ServiceNodeRewards.MaxContributorsExceeded();
        if (serviceNodeParams.fee > MAX_FEE)
            revert ServiceNodeRewards.FeeTooHigh(serviceNodeParams.fee);
        if (contributorsLength > 0) {
            uint256 totalAmount = 0;
            for (uint256 i = 0; i < contributorsLength; ) {
                if (contributors[i].stakedAmount == 0)
                    revert ServiceNodeRewards.ZeroContribution(i);
                totalAmount += contributors[i].stakedAmount;
                unchecked { i += 1; }
            }
            if (totalAmount != requirement)
                revert ServiceNodeRewards.ContributionTotalMismatch(requirement, totalAmount);

            // The operator must contribute >= 25% of the total staking requirement:
            if (contributors[0].stakedAmount * 4 < requirement)
                revert ServiceNodeRewards.InsufficientOperatorContribution(contributors[0].stakedAmount);
        } else {
            contributors    = new IServiceNodeRewards.Contributor[](1);
            contributors[0] = IServiceNodeRewards.Contributor(
                IServiceNodeRewards.Staker(/*addr*/ msg.sender, /*beneficiary*/ msg.sender), requirement);
        }

        if (_isLegacy(s, inNewToken))
            _useGrandfathered(s, serviceNodeParams.serviceNodePubkey, contributors[0].staker.beneficiary);
        return contributors;
    }

    /// @dev Records the stake of a newly registered node, whose operator is its first contributor.
    function _initRegisteredServiceNode(
        RewardsStorage storage s,
        uint64 serviceNodeID,
        IServiceNodeRewards.ServiceNode storage sn,
        IServiceNodeRewards.Contributor[] memory contributors,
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
            s.stakedInNewToken[serviceNodeID] = true;
        s.totalStaked[token] += requirement;

        _updateBLSNonSignerThreshold(s);
    }

    function _useGrandfathered(RewardsStorage storage s, uint256 ed25519Pubkey, address beneficiary) private {
        ServiceNodeRewards.Grandfathered storage entry = s.grandfathered[ed25519Pubkey];
        if (entry.beneficiary != beneficiary || entry.expiry < block.timestamp)
            revert ServiceNodeRewards.NotGrandfathered(ed25519Pubkey);
        entry.expiry = STAKED;
    }

    /// @dev A lane's token and staking requirement: SESH, or `newToken`
    function _lane(RewardsStorage storage s, bool inNewToken) private view returns (IERC20, uint256) {
        return inNewToken ? (s.newToken, s.newTokenStakingRequirement) : (s.designatedToken, s.stakingRequirement);
    }

    /// @dev Whether a stake in this lane is a legacy SESH stake: once `newToken` is set, SESH only
    /// takes grandfathered nodes, and liquidations pay out `newToken` instead
    function _isLegacy(RewardsStorage storage s, bool inNewToken) private view returns (bool) {
        return !inNewToken && address(s.newToken) != address(0);
    }

    /// @dev Removes a node from the list; see `exitNode`.  For a liquidation, the liquidation
    /// event is emitted immediately before the exit event.  Both events are emitted after the
    /// removal, because the BLS12-381 versions carry the key that the removal reads from storage.
    function _exitNode(RewardsStorage storage s, uint64 serviceNodeID, uint256 returnedAmount, bool liquidated) private {
        IServiceNodeRewards.ServiceNode storage sn = s._serviceNodes[serviceNodeID];
        BN256G1.G1Point memory pubkey   = sn.blsPubkey;
        uint256 ed25519Pubkey           = sn.ed25519Pubkey;
        bool inNewToken                 = s.stakedInNewToken[serviceNodeID];
        (IERC20 token, )                = _lane(s, inNewToken);
        s.totalStaked[token]           -= sn.deposit;

        if (!inNewToken && (sn.addedTimestamp < s.grandfatherCutoff || s.grandfathered[ed25519Pubkey].expiry == STAKED))
            s.grandfathered[ed25519Pubkey] = ServiceNodeRewards.Grandfathered(sn.contributors[0].staker.beneficiary,
                                                                              uint64(block.timestamp + s.grandfatherWindow));
        delete s.stakedInNewToken[serviceNodeID];

        bytes32[3] memory bls381Pubkey  = _serviceNodeDelete(s, serviceNodeID);

        _updateBLSNonSignerThreshold(s);
        if (s.bls381Active) {
            if (liquidated)
                emit ServiceNodeRewards.ServiceNodeLiquidatedV2(serviceNodeID, msg.sender, ed25519Pubkey, bls381Pubkey);
            emit ServiceNodeRewards.ServiceNodeExitV2(serviceNodeID, msg.sender, returnedAmount, ed25519Pubkey, bls381Pubkey);
        } else {
            if (liquidated)
                emit ServiceNodeRewards.ServiceNodeLiquidated(serviceNodeID, msg.sender, pubkey);
            emit ServiceNodeRewards.ServiceNodeExit(serviceNodeID, msg.sender, returnedAmount, pubkey);
        }
    }

    function _penalty(RewardsStorage storage s, uint256 requirement) private view returns (uint256 liquidatorAmount, uint256 poolAmount) {
        uint256 ratioSum = s.poolShareOfLiquidationRatio + s.liquidatorRewardRatio + s.recipientRatio;
        liquidatorAmount = (requirement * s.liquidatorRewardRatio) / ratioSum;
        poolAmount = requirement * s.poolShareOfLiquidationRatio == 0
            ? 0
            : (requirement * s.poolShareOfLiquidationRatio - 1) / ratioSum + 1;
    }

    /// @dev Updates the threshold for how many non signers an aggregate signature can contain
    /// before being invalid
    function _updateBLSNonSignerThreshold(RewardsStorage storage s) private {
        uint256 oneThirdOfNodes = s.totalNodes / 3;
        s.blsNonSignerThreshold = oneThirdOfNodes > s.blsNonSignerThresholdMax ? s.blsNonSignerThresholdMax : oneThirdOfNodes;
    }

    /// @dev Adds the service node with the specified BN254 public key to the list.  Reverts if the
    /// service node already exists.
    ///
    /// @return id The ID allocated for the service node and a pointer to its storage (equivalent to
    /// `_serviceNodes[id]`).
    function _serviceNodeAdd(RewardsStorage storage s, BN256G1.G1Point memory blsPubkey, uint256 ed25519Pubkey)
        private returns (uint64 id, IServiceNodeRewards.ServiceNode storage sn) {
        // NOTE: Check keys
        if (blsPubkey.X == 0 || blsPubkey.Y == 0)
            revert ServiceNodeRewards.NullBLSPubkey();

        if (ed25519Pubkey == 0)
            revert ServiceNodeRewards.NullEd25519Pubkey();

        // NOTE: Check if the service node already exists
        // (e.g. <BLS Key> -> <SN> mapping)
        bytes memory blsPubkeyBytes = BN256G1.getKeyForG1Point(blsPubkey);

        // NOTE: Check that keys aren't reused from any currently active node.
        if (s.serviceNodeIDs[blsPubkeyBytes] != LIST_SENTINEL)
            revert ServiceNodeRewards.BLSPubkeyAlreadyExists(s.serviceNodeIDs[blsPubkeyBytes]);

        (id, sn) = _serviceNodeInsert(s, ed25519Pubkey);
        sn.blsPubkey = blsPubkey;

        // NOTE: Create mapping from <BLS Key> -> <SN Linked List Index>
        s.serviceNodeIDs[blsPubkeyBytes] = id;

        if (s.totalNodes == 1) {
            s._aggregatePubkey = blsPubkey;
        } else {
            s._aggregatePubkey = BN256G1.add(s._aggregatePubkey, blsPubkey);
        }
    }

    /// @dev Adds a service node with the specified BLS12-381 public key to the list.  Reverts if the
    /// service node already exists or another node has the key.  `blsPubkey` must be a valid key in
    /// the sense of `BLS12381.isValidPubkey`.
    ///
    /// @return id The ID allocated for the service node and a pointer to its storage (equivalent to
    /// `_serviceNodes[id]`).
    function _bls381ServiceNodeAdd(RewardsStorage storage s, bytes32[3] calldata blsPubkey, uint256 ed25519Pubkey)
        private returns (uint64 id, IServiceNodeRewards.ServiceNode storage sn) {
        if (ed25519Pubkey == 0)
            revert ServiceNodeRewards.NullEd25519Pubkey();
        bytes32 pubkeyHash = keccak256(abi.encode(blsPubkey));
        uint64 holder      = s._bls381PubkeyIDs[pubkeyHash];
        if (holder != LIST_SENTINEL)
            revert ServiceNodeRewards.BLS381PubkeyAlreadyExists(holder);

        (id, sn) = _serviceNodeInsert(s, ed25519Pubkey);
        s._bls381PubkeyIDs[pubkeyHash] = id;
        s._bls381Pubkeys[id]     = blsPubkey;
        s._bls381AggregatePubkey = BLS12381.add(s._bls381AggregatePubkey, blsPubkey);
        s.bls381KeyCount        += 1;
    }

    /// @dev Adds a service node with the given Ed25519 public key to the end of the service node
    /// list, leaving its BLS keys to the caller.
    ///
    /// @return id The ID allocated for the service node and a pointer to its storage (equivalent to
    /// `_serviceNodes[id]`).
    function _serviceNodeInsert(RewardsStorage storage s, uint256 ed25519Pubkey)
        private returns (uint64 id, IServiceNodeRewards.ServiceNode storage sn) {
        if (s.ed25519ToServiceNodeID[ed25519Pubkey] != LIST_SENTINEL)
            revert ServiceNodeRewards.Ed25519PubkeyAlreadyExists(s.ed25519ToServiceNodeID[ed25519Pubkey]);

        // NOTE: Once the contract has started, the number of public keys that can be aggregated in a
        // single block is limited.
        if (s.isStarted) {
            if (s.lastHeightPubkeyWasAggregated < block.number) {
                s.lastHeightPubkeyWasAggregated  = block.number;
                s.numPubkeyAggregationsForHeight = 0;
            }
            s.numPubkeyAggregationsForHeight++;

            uint256 limit = maxPermittedPubkeyAggregations(s.totalNodes);
            if (s.numPubkeyAggregationsForHeight > limit)
                revert ServiceNodeRewards.MaxPubkeyAggregationsExceeded();
        }

        id = s.nextServiceNodeID++;
        ++s.totalNodes;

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
        sn                           = s._serviceNodes[id];
        IServiceNodeRewards.ServiceNode storage sentinel = s._serviceNodes[LIST_SENTINEL];

        uint64 prev                  = sentinel.prev;
        sn.next                      = LIST_SENTINEL; // node->next       = sentinel
        sn.prev                      = prev;                             // node->prev       = sentinel->prev
        sentinel.prev                = id;                               // node->next->prev = node
        s._serviceNodes[prev].next   = id;                               // node->prev->next = node

        // NOTE: Assign node info
        sn.addedTimestamp            = block.timestamp;
        sn.ed25519Pubkey             = ed25519Pubkey;

        // NOTE: Update key mappings
        s.ed25519ToServiceNodeID[ed25519Pubkey] = id;
    }

    /// @dev Deletes the node with `nodeID` from the list.
    /// @return bls381Pubkey The node's BLS12-381 public key, or zeros if it had none
    function _serviceNodeDelete(RewardsStorage storage s, uint64 nodeID) private returns (bytes32[3] memory bls381Pubkey) {
        if (s.totalNodes <= 0)
            revert ServiceNodeRewards.InsufficientNodes();
        if (nodeID == LIST_SENTINEL) revert ServiceNodeRewards.DeleteSentinelNodeNotAllowed();

        IServiceNodeRewards.ServiceNode memory node = s._serviceNodes[nodeID];

        // The following is the deletion pattern in a doubly-linked list
        // with sentinel at index 0
        //
        // ```c
        // node->next->prev = node->prev;
        // node->prev->next = node->next;
        // ```
        s._serviceNodes[node.next].prev = node.prev;
        s._serviceNodes[node.prev].next = node.next;

        // NOTE: Update aggregate BLS key.  The BN254 aggregate is no longer
        // used once the contract has switched to BLS12-381, and nodes added
        // after the switch do not have a BN254 key.
        if (!s.bls381Active)
            s._aggregatePubkey = BN256G1.add(s._aggregatePubkey, BN256G1.negate(node.blsPubkey));
        bls381Pubkey = _removeBLS381Pubkey(s, nodeID);

        // NOTE: Retrieve node keys
        bytes  memory blsPubkeyBytes = BN256G1.getKeyForG1Point(node.blsPubkey);

        // NOTE: Delete mappings
        delete s.ed25519ToServiceNodeID[node.ed25519Pubkey];
        delete s.serviceNodeIDs[blsPubkeyBytes];

        // NOTE: Delete node from EVM storage
        delete s._serviceNodes[nodeID];

        s.totalNodes -= 1;
    }

    /// @dev Removes the BLS12-381 public key, if any, of node `nodeID` from the node and from the
    /// aggregate, and returns it.
    function _removeBLS381Pubkey(RewardsStorage storage s, uint64 nodeID) private returns (bytes32[3] memory pubkey) {
        pubkey = s._bls381Pubkeys[nodeID];
        if (BLS12381.isInfinity(pubkey))
            return pubkey;
        s._bls381AggregatePubkey = BLS12381.subtract(s._bls381AggregatePubkey, pubkey);
        s.bls381KeyCount        -= 1;
        delete s._bls381Pubkeys[nodeID];
        delete s._bls381PubkeyIDs[keccak256(abi.encode(pubkey))];
    }
}
