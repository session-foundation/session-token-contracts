// Copies contract storage from a remote network into Hardhat's in-process fork of it, in bulk.
//
// A public JSON-RPC endpoint keeps the state of a block for only a short window (tens of minutes
// for Arbitrum One's public endpoint), and Hardhat's fork reads the remote state one storage slot
// at a time, as the EVM touches it.  A contract with over a thousand service nodes holds tens of
// thousands of slots that a rehearsal reads, and fetching them one at a time takes longer than the
// window, after which the endpoint refuses to serve the fork block at all.  These helpers instead
// read the slots in bulk at the fork block, write them into the fork with hardhat_setStorageAt, and
// then compare a random sample of the written slots with fresh eth_getStorageAt reads.
//
// The bulk read is an eth_call to each contract with a state override that replaces the
// contract's code, for that call only, with READER below, which returns the contract's own storage
// at the slots given in the calldata.  One call reads thousands of slots, where eth_getStorageAt
// reads one, and the public endpoints limit the number of calls per second.  An endpoint that
// does not support state overrides is read with eth_getStorageAt instead, paced to its limit.
//
// Which slots to copy is derived from the contracts' storage layouts as the compiler reports them.
// A slot that this misses is not copied, and the fork then reads it from the endpoint on demand as
// it would without any copying, so a miss costs time and never gives a wrong value.

const { ethers } = require('ethers');

const RETRIES = 8;

// Returns sload(calldataload(i)) for each 32-byte word i of the calldata, in order:
//   i = 0
//   loop: if !(calldatasize > i) goto end; mstore(i, sload(calldataload(i))); i += 32; goto loop
//   end:  return(0, calldatasize)
const READER = '0x60005b8036111560155780355481526020016002565b366000f3';
const READER_SLOTS_PER_CALL = 5000;
const READER_GAS = 50_000_000;

/**
 * Returns a function that sends a batch of JSON-RPC requests (`{ method, params }`) to `url` and
 * returns their results in order.  It splits the batch into requests of `size`, sends no more
 * than `callsPerSecond` calls a second, and retries with an increasing delay when the endpoint
 * nevertheless signals rate limiting; any other error is thrown.  The function's `stats` count the
 * HTTP requests, the calls and the retries.
 */
function remoteBatch(url, { size = 25, callsPerSecond = 20, log = () => {} } = {}) {
  const stats = { requests: 0, calls: 0, retries: 0 };
  let nextAllowed = 0;
  const rateLimited = (status, error) =>
    status === 429 || status >= 500 || (error && (/rate|limit|too many|busy|timeout/i.test(error.message) || error.code === -32005));
  async function batch(requests) {
    const results = [];
    for (let start = 0; start < requests.length; start += size) {
      const chunk = requests.slice(start, start + size).map((r, i) => ({ jsonrpc: '2.0', id: i, ...r }));
      for (let attempt = 0; ; attempt++) {
        const wait = nextAllowed - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        nextAllowed = Date.now() + (1000 * chunk.length) / callsPerSecond;
        stats.requests += 1;
        stats.calls += chunk.length;
        let status;
        let replies;
        let failure;
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': 'eth-sn-contracts-dry-run' },
            body: JSON.stringify(chunk),
          });
          status = response.status;
          replies = status === 200 ? await response.json() : undefined;
        } catch (error) {
          failure = error;
        }
        const errors = Array.isArray(replies) ? replies.filter((r) => r.error).map((r) => r.error) : [];
        const limited = failure || !Array.isArray(replies) ? rateLimited(status ?? 500) : errors.some((e) => rateLimited(200, e));
        if (Array.isArray(replies) && errors.length === 0 && replies.length === chunk.length) {
          const byId = new Map(replies.map((r) => [r.id, r.result]));
          for (let i = 0; i < chunk.length; i++) results.push(byId.get(i));
          break;
        }
        if (!limited || attempt >= RETRIES)
          throw new Error(`JSON-RPC batch to ${url} failed: ${failure?.message ?? (errors[0] ? JSON.stringify(errors[0]) : `HTTP ${status}`)}`);
        const delay = 1000 * 2 ** attempt;
        stats.retries += 1;
        log(`rate limited by ${url}; retrying in ${delay / 1000} s`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    return results;
  }
  batch.stats = stats;
  return batch;
}

/** Returns the storage layout of the contract `fqn` from its build info. */
async function storageLayout(hre, fqn) {
  const [source, name] = fqn.split(':');
  const buildInfo = await hre.artifacts.getBuildInfo(fqn);
  const layout = buildInfo?.output.contracts[source][name].storageLayout;
  if (!layout) throw new Error(`no storage layout for ${fqn}`);
  return layout;
}

/** Returns the slot of a mapping's entry for the encoded `key` (32 bytes for value types). */
function mappingSlot(key, slot) {
  return BigInt(ethers.keccak256(ethers.concat([key, ethers.toBeHex(slot, 32)])));
}

/** Encodes a value-type mapping key as the 32 bytes that its slot is hashed from. */
function wordKey(value) {
  return ethers.toBeHex(BigInt(value), 32);
}

/**
 * Returns the slots that a value of type `typeId` stored at `base` occupies in place, and the
 * dynamic arrays within it (their length slots and types), whose elements live elsewhere.
 * Mappings occupy no slots in place.
 */
function valueSlots(layout, typeId, base) {
  const type = layout.types[typeId];
  const slots = new Set();
  const arrays = [];
  if (type.encoding === 'inplace' && type.members) {
    for (const member of type.members) {
      const inner = valueSlots(layout, member.type, base + BigInt(member.slot));
      inner.slots.forEach((s) => slots.add(s));
      arrays.push(...inner.arrays);
    }
  } else if (type.encoding === 'inplace') {
    const words = BigInt(Math.ceil(Number(type.numberOfBytes) / 32));
    for (let i = 0n; i < words; i++) slots.add(base + i);
  } else if (type.encoding === 'dynamic_array') {
    slots.add(base);
    arrays.push({ lengthSlot: base, typeId });
  } else if (type.encoding === 'bytes') {
    slots.add(base);
  }
  return { slots: [...slots], arrays };
}

/** Returns the slots of the first `length` elements of the dynamic array at `lengthSlot`. */
function arrayElementSlots(layout, typeId, lengthSlot, length) {
  const element = layout.types[layout.types[typeId].base];
  const start = BigInt(ethers.keccak256(ethers.toBeHex(lengthSlot, 32)));
  const bytes = Number(element.numberOfBytes);
  const result = { slots: [], arrays: [] };
  if (bytes < 32) {
    const words = Math.ceil((length * bytes) / 32);
    for (let i = 0; i < words; i++) result.slots.push(start + BigInt(i));
    return result;
  }
  const words = BigInt(Math.ceil(bytes / 32));
  for (let i = 0n; i < BigInt(length); i++) {
    const inner = valueSlots(layout, layout.types[typeId].base, start + i * words);
    result.slots.push(...inner.slots);
    result.arrays.push(...inner.arrays);
  }
  return result;
}

/** Returns the slot and type of the state variable `label` in `layout`. */
function variable(layout, label) {
  const entry = layout.storage.find((s) => s.label === label);
  if (!entry) throw new Error(`no state variable ${label} in the layout`);
  return { slot: BigInt(entry.slot), type: entry.type };
}

/** Returns the slots and arrays of every state variable in `layout` that is stored in place. */
function stateSlots(layout) {
  const result = { slots: [], arrays: [] };
  for (const entry of layout.storage) {
    const inner = valueSlots(layout, entry.type, BigInt(entry.slot));
    result.slots.push(...inner.slots);
    result.arrays.push(...inner.arrays);
  }
  return result;
}

/**
 * Reads `slots` (`{ address, slot }`) from the remote network at `block` with eth_getStorageAt,
 * one call per slot, through `remote`, a batch function, and returns them with their values.
 */
async function readSlots(remote, block, slots) {
  const values = await remote(slots.map(({ address, slot }) =>
    ({ method: 'eth_getStorageAt', params: [address, ethers.toQuantity(slot), ethers.toQuantity(block)] })));
  return slots.map((s, i) => ({ ...s, value: ethers.zeroPadValue(values[i], 32) }));
}

/**
 * Reads `slots` (`{ address, slot }`) from the remote network at `block` with eth_call and a state
 * override that runs READER at each contract's address, through `remote`, and returns them with
 * their values.
 */
async function readSlotsByOverride(remote, block, slots) {
  const requests = [];
  const groups = [];
  const byAddress = new Map();
  for (const entry of slots) {
    if (!byAddress.has(entry.address)) byAddress.set(entry.address, []);
    byAddress.get(entry.address).push(entry);
  }
  for (const [address, entries] of byAddress)
    for (let start = 0; start < entries.length; start += READER_SLOTS_PER_CALL) {
      const group = entries.slice(start, start + READER_SLOTS_PER_CALL);
      groups.push(group);
      requests.push({
        method: 'eth_call',
        params: [
          { to: address, data: ethers.concat(group.map(({ slot }) => ethers.toBeHex(slot, 32))), gas: ethers.toQuantity(READER_GAS) },
          ethers.toQuantity(block),
          { [address]: { code: READER } },
        ],
      });
    }
  const results = await remote(requests);
  const values = new Map();
  groups.forEach((group, i) => {
    const words = ethers.dataLength(results[i]) / 32;
    if (words !== group.length) throw new Error(`a state-override read returned ${words} words for ${group.length} slots`);
    group.forEach((entry, j) => values.set(entry, ethers.dataSlice(results[i], 32 * j, 32 * (j + 1))));
  });
  return slots.map((entry) => ({ ...entry, value: values.get(entry) }));
}

/**
 * Returns whether the remote network reads `address`'s storage at `block` correctly through
 * readSlotsByOverride: the call must succeed and agree with eth_getStorageAt at `slots`.
 */
async function supportsOverride(remote, block, address, slots) {
  const entries = slots.map((slot) => ({ address, slot }));
  try {
    const [byOverride, plain] = [await readSlotsByOverride(remote, block, entries), await readSlots(remote, block, entries)];
    return byOverride.every((e, i) => e.value === plain[i].value);
  } catch {
    return false;
  }
}

/** Writes `entries` (`{ address, slot, value }`) into the in-process network `provider`. */
async function writeSlots(provider, entries) {
  for (const { address, slot, value } of entries)
    await provider.send('hardhat_setStorageAt', [address, ethers.toQuantity(slot), value]);
}

/**
 * Compares the in-process network's value of `count` randomly chosen `entries` with a fresh read
 * of the remote network at `block`, and throws on any difference.  Returns the number compared.
 */
async function verifySample(provider, remote, block, entries, count) {
  const chosen = [...entries];
  for (let i = chosen.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
  }
  const sample = chosen.slice(0, count);
  const fresh = await readSlots(remote, block, sample);
  const differences = [];
  for (let i = 0; i < sample.length; i++) {
    const local = ethers.zeroPadValue(
      await provider.send('eth_getStorageAt', [sample[i].address, ethers.toQuantity(sample[i].slot), 'latest']), 32);
    if (local !== fresh[i].value)
      differences.push(`${sample[i].address} slot ${ethers.toQuantity(sample[i].slot)}: fork ${local}, chain ${fresh[i].value}`);
  }
  if (differences.length > 0)
    throw new Error(`the fork's copied storage differs from the chain at block ${block}:\n  ${differences.join('\n  ')}`);
  return sample.length;
}

module.exports = {
  remoteBatch,
  storageLayout,
  mappingSlot,
  wordKey,
  valueSlots,
  arrayElementSlots,
  variable,
  stateSlots,
  readSlots,
  readSlotsByOverride,
  supportsOverride,
  writeSlots,
  verifySample,
};
