import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  Address,
  beginCell,
  Cell,
  Dictionary,
  internal,
  SendMode,
  StateInit,
  storeMessageRelaxed,
  toNano,
} from "@ton/core";
import { CONTRACT, MULTISIG } from "../src/constants";
import { Tonstakers } from "../src/tonstakers";

// Orders are read through the public method, with only the HTTP API replaced.

const address = (n: number) => new Address(0, Buffer.alloc(32, n));

const POOL = Address.parse(CONTRACT.STAKING_CONTRACT_ADDRESS);
const JETTON_MASTER = address(0x0a);
const MULTISIG_ADDRESS = address(0x01);
const ORDER = address(0x02);
const SIGNER = address(0x03);
const STRANGER = address(0x04);
const MULTISIG_TSTON_WALLET = address(0x05);
const STRANGER_TSTON_WALLET = address(0x06);

const realFetch = globalThis.fetch;
const realConsoleError = console.error;

let orderCell: Cell;
let orderSeqno: bigint;
let tsTonWalletFails: boolean;

const cellItem = (cell: Cell) => ({
  type: "cell",
  cell: cell.toBoc().toString("hex"),
});
const addressItem = (value: Address) =>
  cellItem(beginCell().storeAddress(value).endCell());
const numItem = (value: number | bigint) => ({ type: "num", num: `0x${value.toString(16)}` });

const signersCell = () => {
  const dict = Dictionary.empty(
    Dictionary.Keys.Uint(8),
    Dictionary.Values.Address(),
  );
  dict.set(0, SIGNER);
  dict.set(1, address(0x07));
  return beginCell().storeDictDirect(dict).endCell();
};

const getMethods: Record<string, (args: string[]) => object | null> = {
  get_multisig_data: () => ({
    stack: [numItem(1), numItem(2), cellItem(signersCell()), { type: "null" }],
  }),
  // Like the real API, takes a long number only in hex.
  get_order_address: ([seqno]) =>
    seqno.startsWith("0x") || seqno.length < 19
      ? { stack: [addressItem(BigInt(seqno) === orderSeqno ? ORDER : STRANGER)] }
      : null,
  get_order_data: () => ({
    stack: [
      addressItem(MULTISIG_ADDRESS),
      numItem(orderSeqno),
      numItem(2),
      numItem(0),
      cellItem(signersCell()),
      numItem(0),
      numItem(0),
      numItem(Math.floor(Date.now() / 1000) + 3600),
      cellItem(orderCell),
    ],
  }),
  get_wallet_address: ([owner]) => ({
    stack: [],
    decoded: {
      jetton_wallet_address: (Address.parse(owner).equals(MULTISIG_ADDRESS)
        ? MULTISIG_TSTON_WALLET
        : STRANGER_TSTON_WALLET
      ).toRawString(),
    },
  }),
  get_pool_full_data: () => ({ stack: [], decoded: {} }),
};

const respond = (url: URL): object | null => {
  const method = url.pathname.match(/\/methods\/(\w+)$/)?.[1];
  if (method === "get_wallet_address" && tsTonWalletFails) return null;
  if (method && getMethods[method]) {
    const result = getMethods[method](url.searchParams.getAll("args"));
    return result && { success: true, exit_code: 0, ...result };
  }
  if (url.pathname.includes("/staking/pool/")) {
    return { pool: { liquid_jetton_master: JETTON_MASTER.toRawString() } };
  }
  if (url.pathname.endsWith("/transactions")) {
    const init = {
      op_code: `0x${MULTISIG.OP_ORDER_INIT.toString(16)}`,
      destination: { address: ORDER.toRawString() },
    };
    return { transactions: [{ out_msgs: [init] }] };
  }
  if (url.pathname.includes("/accounts/")) return { balance: 0 };
  return null;
};

beforeEach(() => {
  tsTonWalletFails = false;
  orderSeqno = BigInt(0);
  console.error = () => {};
  globalThis.fetch = (async (input: any) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? input);
    const body = respond(url);
    return new Response(JSON.stringify(body ?? { error: "not found" }), {
      status: body ? 200 : 500,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
});

const createSdk = async () => {
  const sent: { address: string; payload: string }[] = [];
  let setWallet: (wallet: any) => void = () => {};
  const sdk = new Tonstakers({
    connector: {
      onStatusChange: (callback) => {
        setWallet = callback;
      },
      sendTransaction: async ({ messages }) => {
        sent.push(...messages);
        return { boc: "" };
      },
    },
  });
  const ready = new Promise((resolve) =>
    sdk.addEventListener("initialized", resolve, { once: true }),
  );
  setWallet({ account: { address: SIGNER.toRawString(), chain: "-239" } });
  await ready;
  return { sdk, sent };
};

const readOrder = async (cell: Cell, sdk?: Tonstakers) => {
  orderCell = cell;
  const reader = sdk ?? (await createSdk()).sdk;
  const orders = await reader.getMultisigPendingOrders(MULTISIG_ADDRESS);
  assert.equal(orders.length, 1, "the order must stay in the list");
  return orders[0];
};

const toRaw = (cell: Cell) => cell.toBoc().toString("base64");

const order = (actions: Record<number, Cell>) => {
  const dict = Dictionary.empty(
    Dictionary.Keys.Uint(8),
    Dictionary.Values.Cell(),
  );
  for (const [index, action] of Object.entries(actions)) {
    dict.set(Number(index), action);
  }
  return beginCell().storeDictDirect(dict).endCell();
};

const send = (
  to: Address,
  value: string,
  body: Cell = Cell.EMPTY,
  {
    op = MULTISIG.ACTION_SEND_MESSAGE,
    mode = SendMode.PAY_GAS_SEPARATELY as number,
    bounce = true,
    init = undefined as StateInit | undefined,
    tail = "",
  } = {},
) =>
  beginCell()
    .storeUint(op, 32)
    .storeUint(mode, 8)
    .storeRef(
      beginCell()
        .store(
          storeMessageRelaxed(
            internal({ to, value: toNano(value), bounce, init, body }),
          ),
        )
        .endCell(),
    )
    .storeStringTail(tail)
    .endCell();

const stakeBody = beginCell()
  .storeUint(CONTRACT.PAYLOAD_STAKE, 32)
  .storeUint(1, 64)
  .storeUint(CONTRACT.PARTNER_CODE, 64)
  .endCell();

const unstakeBodyFor = (response: Address) =>
  beginCell()
    .storeUint(CONTRACT.PAYLOAD_UNSTAKE, 32)
    .storeUint(0, 64)
    .storeCoins(toNano("50"))
    .storeAddress(response)
    .storeMaybeRef(beginCell().storeUint(0, 2).endCell())
    .endCell();
const unstakeBody = unstakeBodyFor(MULTISIG_ADDRESS);

const updateParams = beginCell()
  .storeUint(MULTISIG.ACTION_UPDATE_PARAMS, 32)
  .storeUint(1, 8)
  .storeRef(signersCell())
  .storeBit(false)
  .endCell();

// The actions of an order that the SDK itself has sent to the multisig.
const actionsOfSentOrder = (payload: string) =>
  Cell.fromBase64(payload).refs[0];

test("names a stake order that the SDK created", async () => {
  const { sdk, sent } = await createSdk();
  await sdk.createStakeOrder(MULTISIG_ADDRESS, toNano("100"));
  const info = await readOrder(actionsOfSentOrder(sent[0].payload), sdk);

  assert.deepEqual(info.action, { kind: "stake", amount: toNano("100") });
  assert.equal(info.actions.length, 1);
  assert.equal(info.actions[0].type, "message");
  assert.ok(info.actions[0].destination?.equals(POOL));
  assert.equal(info.actions[0].amount, toNano("101"));
});

test("names an unstake order that the SDK created", async () => {
  const { sdk, sent } = await createSdk();
  await sdk.createUnstakeOrder(MULTISIG_ADDRESS, toNano("50"));
  const info = await readOrder(actionsOfSentOrder(sent[0].payload), sdk);

  assert.deepEqual(info.action, { kind: "unstake", amount: toNano("50") });
  assert.equal(info.actions.length, 1);
  assert.ok(info.actions[0].destination?.equals(MULTISIG_TSTON_WALLET));
});

test("does not name an order of several actions and returns all of them", async () => {
  const stake = send(POOL, "101", stakeBody);
  const other = send(STRANGER, "7");
  const info = await readOrder(order({ 0: stake, 1: other }));

  assert.equal(info.action, null);
  assert.deepEqual(
    info.actions.map((a) => [a.type, a.destination?.toString(), a.amount, a.raw]),
    [
      ["message", POOL.toString(), toNano("101"), toRaw(stake)],
      ["message", STRANGER.toString(), toNano("7"), toRaw(other)],
    ],
  );
});

test("returns the actions in the order the multisig runs them, whatever their numbers", async () => {
  const info = await readOrder(
    order({ 200: send(STRANGER, "3"), 5: send(POOL, "2"), 9: updateParams }),
  );

  assert.equal(info.action, null);
  assert.deepEqual(
    info.actions.map((a) => [a.type, a.amount]),
    [
      ["message", toNano("2")],
      ["update_params", null],
      ["message", toNano("3")],
    ],
  );
});

test("does not name a stake sent to another address", async () => {
  const info = await readOrder(order({ 0: send(STRANGER, "101", stakeBody) }));

  assert.equal(info.action, null);
  assert.equal(info.actions.length, 1);
  assert.ok(info.actions[0].destination?.equals(STRANGER));
  assert.equal(info.actions[0].amount, toNano("101"));
});

test("does not name an unstake sent to a tsTON wallet of another owner", async () => {
  const info = await readOrder(
    order({ 0: send(STRANGER_TSTON_WALLET, "1.05", unstakeBody) }),
  );

  assert.equal(info.action, null);
  assert.ok(info.actions[0].destination?.equals(STRANGER_TSTON_WALLET));
});

test("reports a change of the multisig's parameters", async () => {
  const info = await readOrder(order({ 0: updateParams }));

  assert.equal(info.action, null);
  assert.deepEqual(info.actions, [
    {
      type: "update_params",
      destination: null,
      amount: null,
      sendMode: null,
      raw: toRaw(updateParams),
    },
  ]);
});

test("returns an action of an unknown type with its raw data", async () => {
  // Everything but the type is the same as in a message.
  const action = send(STRANGER, "7", Cell.EMPTY, { op: 0x12345678 });
  const info = await readOrder(order({ 0: action }));

  assert.equal(info.action, null);
  assert.deepEqual(info.actions, [
    {
      type: "unknown",
      destination: null,
      amount: null,
      sendMode: null,
      raw: toRaw(action),
    },
  ]);
});

test("returns an outgoing external message as unknown", async () => {
  const message = beginCell()
    .store(
      storeMessageRelaxed({
        info: { type: "external-out", createdLt: BigInt(0), createdAt: 0 },
        body: Cell.EMPTY,
      }),
    )
    .endCell();
  const action = beginCell()
    .storeUint(MULTISIG.ACTION_SEND_MESSAGE, 32)
    .storeUint(SendMode.PAY_GAS_SEPARATELY, 8)
    .storeRef(message)
    .endCell();
  const info = await readOrder(order({ 0: action }));

  assert.equal(info.action, null);
  assert.equal(info.actions[0].type, "unknown");
  assert.equal(info.actions[0].raw, toRaw(action));
});

test("returns a message that holds one more order as unknown", async () => {
  const inner = beginCell()
    .storeUint(0xa32c59bf, 32)
    .storeUint(0, 64)
    .storeRef(order({ 0: send(STRANGER, "7") }))
    .endCell();
  const nested = send(MULTISIG_ADDRESS, "0.05", inner);
  const info = await readOrder(
    order({ 0: nested, 1: send(MULTISIG_ADDRESS, "1") }),
  );

  assert.equal(info.action, null);
  assert.deepEqual(
    info.actions.map((a) => [a.type, a.amount]),
    [
      ["unknown", null],
      ["message", toNano("1")],
    ],
  );
  assert.equal(info.actions[0].raw, toRaw(nested));
});

test("names only what the SDK itself writes", async () => {
  const init = { code: Cell.EMPTY, data: Cell.EMPTY };
  const own = MULTISIG_TSTON_WALLET;
  const { sdk } = await createSdk();
  const named = async (action: Cell) =>
    (await readOrder(order({ 0: action }), sdk)).action?.kind ?? null;

  assert.equal(await named(send(POOL, "101", stakeBody)), "stake");
  assert.equal(await named(send(POOL, "101", stakeBody, { init })), null);
  assert.equal(await named(send(POOL, "101", stakeBody, { tail: "x" })), null);
  assert.equal(await named(send(POOL, "1", stakeBody)), null);
  assert.equal(await named(send(own, "1.05", unstakeBody)), "unstake");
  assert.equal(
    await named(send(own, "1.05", unstakeBodyFor(STRANGER))),
    null,
  );
  // More than the fee: the rest of the sum would leave unmentioned.
  assert.equal(await named(send(own, "500", unstakeBody)), null);
});

test("reads an order whose dictionary is written in the longer form", async () => {
  // Some tools do not shorten the key of the only action; the multisig takes both.
  const stake = send(POOL, "101", stakeBody);
  const cell = beginCell()
    .storeUint(0b10, 2)
    .storeUint(8, 4)
    .storeUint(0, 8)
    .storeRef(stake)
    .endCell();
  assert.ok(!cell.equals(order({ 0: stake })));
  const info = await readOrder(cell);

  assert.deepEqual(info.action, { kind: "stake", amount: toNano("100") });
  assert.equal(info.actions[0].type, "message");
});

test("keeps an order with a long random number in the list", async () => {
  orderSeqno = BigInt(`0x${"7a".repeat(32)}`);
  const info = await readOrder(order({ 0: send(POOL, "101", stakeBody) }));

  assert.equal(info.seqno, orderSeqno);
  assert.deepEqual(info.action, { kind: "stake", amount: toNano("100") });
});

test("returns the whole order as unknown when a part of it cannot be read", async () => {
  const [readable] = order({
    0: send(POOL, "101", stakeBody),
    128: send(STRANGER, "7"),
  }).refs;
  const unreadable = beginCell()
    .storeUint(2, 8)
    .storeBuffer(Buffer.alloc(32, 9))
    .endCell({ exotic: true });
  const cell = beginCell()
    .storeUint(0, 2)
    .storeRef(readable)
    .storeRef(unreadable)
    .endCell();
  const info = await readOrder(cell);

  assert.equal(info.action, null);
  assert.deepEqual(info.actions, [
    {
      type: "unknown",
      destination: null,
      amount: null,
      sendMode: null,
      raw: toRaw(cell),
    },
  ]);
});

test("returns a message that also carries other currencies as unknown", async () => {
  const other = Dictionary.empty(
    Dictionary.Keys.Uint(32),
    Dictionary.Values.BigVarUint(5),
  );
  other.set(100, BigInt(1));
  const message = internal({ to: POOL, value: toNano("101"), body: stakeBody });
  if (message.info.type !== "internal") throw new Error("unexpected type");
  message.info.value.other = other;
  const action = beginCell()
    .storeUint(MULTISIG.ACTION_SEND_MESSAGE, 32)
    .storeUint(SendMode.PAY_GAS_SEPARATELY, 8)
    .storeRef(beginCell().store(storeMessageRelaxed(message)).endCell())
    .endCell();
  const info = await readOrder(order({ 0: action }));

  assert.equal(info.action, null);
  assert.equal(info.actions[0].type, "unknown");
  assert.equal(info.actions[0].raw, toRaw(action));
});

test("reads a full order of 255 actions", async () => {
  const actions: Record<number, Cell> = {};
  for (let i = 0; i < 255; i++) actions[i] = send(STRANGER, String(i + 1));
  const info = await readOrder(order(actions));

  assert.equal(info.action, null);
  assert.equal(info.actions.length, 255);
  assert.equal(info.actions[254].amount, toNano("255"));
});

test("answers at once for an order nested deeper than a dictionary can be", async () => {
  let node = beginCell().storeRef(Cell.EMPTY).endCell();
  for (let i = 0; i < 26; i++) {
    node = beginCell().storeUint(0, 2).storeRef(node).storeRef(node).endCell();
  }
  const cell = beginCell()
    .storeUint(0b01111111110, 11)
    .storeUint(0, 9)
    .storeRef(node)
    .storeRef(node)
    .endCell();
  const started = Date.now();
  const info = await readOrder(cell);

  assert.ok(Date.now() - started < 1000);
  assert.equal(info.action, null);
  assert.equal(info.actions[0].type, "unknown");
});

test("gives no amount for a message that takes the rest of the balance or of the incoming sum", async () => {
  for (const mode of [
    SendMode.CARRY_ALL_REMAINING_BALANCE,
    SendMode.CARRY_ALL_REMAINING_INCOMING_VALUE,
  ]) {
    const info = await readOrder(
      order({ 0: send(POOL, "101", stakeBody, { mode }) }),
    );

    assert.equal(info.action, null);
    assert.equal(info.actions[0].amount, null);
    assert.equal(info.actions[0].sendMode, mode);
  }
});

test("does not name a stake that would not come back if the pool refuses it", async () => {
  const info = await readOrder(
    order({ 0: send(POOL, "101", stakeBody, { bounce: false }) }),
  );

  assert.equal(info.action, null);
});

test("keeps an unstake order in the list, unnamed, when the tsTON wallet cannot be looked up", async () => {
  const { sdk } = await createSdk();
  tsTonWalletFails = true;
  const info = await readOrder(
    order({ 0: send(MULTISIG_TSTON_WALLET, "1.05", unstakeBody) }),
    sdk,
  );

  assert.equal(info.action, null);
  assert.ok(info.actions[0].destination?.equals(MULTISIG_TSTON_WALLET));
});
