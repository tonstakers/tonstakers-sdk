import {
  Address,
  beginCell,
  Cell,
  Dictionary,
  fromNano,
  internal,
  loadMessageRelaxed,
  SendMode,
  storeMessageRelaxed,
  toNano,
} from "@ton/core";
import { Api, ApyHistory, HttpClient, NftItem } from "tonapi-sdk-js";
import { BLOCKCHAIN, CONTRACT, MULTISIG, TIMING } from "./constants";
import { log } from "./utils";

interface SendTransactionResponse {
  boc: string;
}

interface TransactionMessage {
  address: string;
  amount: string;
  payload: string;
}

interface TransactionDetails {
  validUntil: number;
  messages: TransactionMessage[];
}

export interface IWalletConnector {
  sendTransaction: (
    transactionDetails: TransactionDetails,
  ) => Promise<SendTransactionResponse>;
  onStatusChange: (callback: (wallet: any) => void) => void | (() => void);
}

interface TonstakersOptions {
  connector: IWalletConnector;
  partnerCode?: number;
  tonApiKey?: string;
}

interface NftItemWithEstimates extends NftItem {
  estimatedPayoutDateTime: number;
  roundEndTime: number;
  tsTONAmount: number;
}

export interface RoundInfo {
  withdrawal_payout: string;
  cycle_start: number;
  cycle_end: number;
}

export interface WithdrawalPayoutData {
  active_collections: RoundInfo[];
}

export interface MultisigData {
  address: Address;
  threshold: number;
  signers: Address[];
  proposers: Address[];
  nextOrderSeqno: bigint | null;
  allowArbitraryOrderSeqno: boolean;
  balance: bigint;
  isSigner: boolean;
  isProposer: boolean;
  signerIndex: number | null;
  proposerIndex: number | null;
}

export type MultisigOrderActionKind = "stake" | "unstake";

export interface MultisigOrderAction {
  kind: MultisigOrderActionKind;
  amount: bigint;
}

/** One action of an order, as the multisig will run it. */
export interface MultisigOrderActionDetails {
  /**
   * "message" sends a message, "update_params" changes the signers, proposers
   * or threshold, "unknown" is anything else, also a message that makes the
   * multisig run one more order.
   */
  type: "message" | "update_params" | "unknown";
  destination: Address | null;
  /**
   * Nanotons the message carries, before network fees. Null when the message
   * does not fix the sum, e.g. takes the whole remaining balance (`sendMode`).
   */
  amount: bigint | null;
  sendMode: number | null;
  /** Base64 BoC of the action, or of the whole order if it can't be split. */
  raw: string | null;
}

export interface MultisigOrderInfo {
  orderAddress: Address;
  multisigAddress: Address;
  seqno: bigint;
  threshold: number;
  approvalsNum: number;
  approvalsMask: bigint;
  approvals: boolean[];
  signers: Address[];
  expirationDate: number;
  executed: boolean;
  expired: boolean;
  canApprove: boolean;
  signerIndex: number | null;
  /**
   * Set only if the whole order is one stake or one unstake for this multisig.
   * Null means the order does something else: warn the signer, show `actions`.
   */
  action: MultisigOrderAction | null;
  /** Every action of the order. Never empty. */
  actions: MultisigOrderActionDetails[];
}

export interface MultisigOrderOptions {
  expirationDate?: number;
  valueForDeploy?: bigint;
  queryId?: bigint;
  orderSeqno?: bigint;
}

export interface MultisigUnstakeOrderOptions extends MultisigOrderOptions {
  waitTillRoundEnd?: boolean;
  fillOrKill?: boolean;
}

interface TvmStackRecord {
  type: "cell" | "num" | "nan" | "null" | "tuple";
  cell?: string;
  slice?: string;
  num?: string;
  tuple?: TvmStackRecord[];
}

class Tonstakers extends EventTarget {
  private connector: IWalletConnector;
  private client!: Api<any>;
  private walletAddress?: Address;
  private stakingContractAddress?: Address;
  private partnerCode: number;
  private jettonWalletAddress?: Address;
  private walletSetupId = 0;
  private tonApiKey?: string;
  public ready: boolean;
  public isTestnet: boolean;

  constructor({
                connector,
                partnerCode = CONTRACT.PARTNER_CODE,
                tonApiKey,
              }: TonstakersOptions) {
    super();
    this.connector = connector;
    this.partnerCode = partnerCode;
    this.tonApiKey = tonApiKey;
    this.ready = false;
    this.isTestnet = false;

    this.setupClient();
    this.initialize().catch((error) => {
      console.error("Initialization error:", error);
    });
  }

  private async getWithdrawalPayouts(): Promise<WithdrawalPayoutData | undefined> {
    try {

      const requestOptions: RequestInit = {
        method: "GET",
        redirect: "follow",
      };

      const response = await fetch("https://api.tonstakers.com/api/v1/pool/withdrawal_payout", requestOptions);
      if (!response.ok) {
        throw new Error(`HTTP error! Status: ${response.status}`);
      }

      const result = await response.json();
      return result.data;
    } catch (error) {
      console.error('Error fetching withdrawal payouts:', error);
      return undefined;
    }
  }

  private async setupClient(): Promise<void> {
    log("Setting up Tonstakers SDK, isTestnet:", this.isTestnet);
    const baseApiParams = this.tonApiKey
      ? {
        headers: {
          Authorization: `Bearer ${this.tonApiKey}`,
          "Content-type": "application/json",
        },
      }
      : {};
    const httpClient = new HttpClient({
      baseUrl: this.isTestnet ? BLOCKCHAIN.API_URL_TESTNET : BLOCKCHAIN.API_URL,
      baseApiParams,
    });
    this.client = new Api(httpClient);
    this.stakingContractAddress = Address.parse(
      this.isTestnet
        ? CONTRACT.STAKING_CONTRACT_ADDRESS_TESTNET
        : CONTRACT.STAKING_CONTRACT_ADDRESS,
    );
  }

  private async initialize(): Promise<void> {
    this.connector.onStatusChange(async (wallet) => {
      if (wallet?.account?.address) {
        await this.setupWallet(wallet);
      } else {
        this.deinitialize();
      }
    });
  }

  private deinitialize(): void {
    log("Deinitializing Tonstakers...");
    this.walletSetupId++; // cancel any in-flight setupWallet
    this.ready = false;
    this.walletAddress = undefined;
    this.jettonWalletAddress = undefined;
    this.dispatchEvent(new Event("deinitialized"));
  }

  private async setupWallet(wallet: any): Promise<void> {
    log("Setting up wallet for Tonstakers...");

    const setupId = ++this.walletSetupId;
    const newAddress = Address.parse(wallet.account.address);
    const isTestnet = wallet.account.chain === BLOCKCHAIN.CHAIN_DEV;
    const changed =
      !this.walletAddress ||
      !newAddress.equals(this.walletAddress) ||
      isTestnet !== this.isTestnet;

    if (changed) {
      // Don't let stake/unstake run with a wallet and jetton wallet that
      // belong to different accounts or networks while we re-resolve.
      this.ready = false;
      this.walletAddress = undefined;
      this.jettonWalletAddress = undefined;
    }

    // Switch network (API + staking contract) before resolving the jetton wallet.
    this.isTestnet = isTestnet;
    await this.setupClient();

    const jettonWallet =
      !changed && this.jettonWalletAddress
        ? this.jettonWalletAddress
        : await this.getJettonWalletAddress(newAddress);

    // A newer status change arrived while we were awaiting; drop this result.
    if (setupId !== this.walletSetupId) return;

    this.walletAddress = newAddress;
    this.jettonWalletAddress = jettonWallet;
    this.ready = true;
    this.dispatchEvent(new Event("initialized"));
  }

  async fetchStakingPoolInfo() {
    const getPoolInfo = async () => {
      const poolInfo = await this.client.staking.getStakingPoolInfo(
        this.stakingContractAddress!.toString(),
      );
      const poolFullData =
        await this.client.blockchain.execGetMethodForBlockchainAccount(
          this.stakingContractAddress!.toString(),
          "get_pool_full_data",
        );

      return {
        poolInfo: poolInfo.pool,
        poolFullData: poolFullData.decoded,
      };
    };

    return await getPoolInfo();
  }

  async getCurrentApy(): Promise<number> {
    if (!this.stakingContractAddress)
      throw new Error("Staking contract address not set.");
    try {
      const response = await this.fetchStakingPoolInfo();
      return response.poolInfo.apy;
    } catch {
      console.error("Failed to get current APY");
      throw new Error("Could not retrieve current APY.");
    }
  }

  async getHistoricalApy(): Promise<ApyHistory[]> {
    const stakingAddress = this.stakingContractAddress;

    if (!stakingAddress) throw new Error("Staking contract address not set.");

    try {
      const stakingHistory = await this.client!.staking.getStakingPoolHistory(stakingAddress.toString())
      return stakingHistory.apy;
    } catch {
      console.error("Failed to get historical APY");
      throw new Error("Could not retrieve historical APY.");
    }
  }

  async getTvl(): Promise<number> {
    if (!this.stakingContractAddress)
      throw new Error("Staking contract address not set.");
    try {
      const response = await this.fetchStakingPoolInfo();
      return response.poolInfo.total_amount;
    } catch {
      console.error("Failed to get TVL");
      throw new Error("Could not retrieve TVL.");
    }
  }

  async getStakersCount(): Promise<number> {
    if (!this.stakingContractAddress)
      throw new Error("Staking contract address not set.");
    try {
      const response = await this.fetchStakingPoolInfo();
      return response.poolInfo.current_nominators;
    } catch {
      console.error("Failed to get stakers count");
      throw new Error("Could not retrieve stakers count.");
    }
  }

  async getRates(): Promise<any> {
    if (!this.stakingContractAddress)
      throw new Error("Staking contract address not set.");
    try {
      const poolData = await this.fetchStakingPoolInfo();

      const poolBalance = poolData.poolFullData.total_balance;
      const poolSupply = poolData.poolFullData.supply;
      const tsTONTON = poolBalance / poolSupply;

      const poolProjectedBalance = poolData.poolFullData.projected_balance;
      const poolProjectedSupply = poolData.poolFullData.projected_supply;
      const tsTONTONProjected = poolProjectedBalance / poolProjectedSupply;

      const TONUSD = await this.getTonPrice();
      return {
        TONUSD,
        tsTONTON,
        tsTONTONProjected,
      };
    } catch {
      console.error("Failed to get rates");
      throw new Error("Could not retrieve rates.");
    }
  }

  private async getTonPrice(): Promise<number> {
    try {
      const response = await this.client!.rates.getRates({
        tokens: ["ton"],
        currencies: ["usd"],
      });
      const tonPrice = response.rates?.TON?.prices?.USD;

      return tonPrice || 0;
    } catch {
      return 0;
    }
  }

  async getStakedBalance(): Promise<number> {
    if (!this.jettonWalletAddress)
      throw new Error("Jetton wallet address is not set.");

    const addressString = this.jettonWalletAddress.toString();

    try {
      const jettonWalletData = await this.client!.blockchain.execGetMethodForBlockchainAccount(
        addressString,
        "get_wallet_data",
      );

      const formattedBalance = jettonWalletData.decoded.balance;
      log(`Current tsTON balance: ${formattedBalance}`);

      return formattedBalance;
    } catch {
      return 0;
    }
  }

  async getMultisigStakedBalance(
    multisigAddress: string | Address,
  ): Promise<number> {
    const addr =
      typeof multisigAddress === "string"
        ? Address.parse(multisigAddress)
        : multisigAddress;
    try {
      const jettonWallet = await this.getJettonWalletAddress(addr);
      const data = await this.client.blockchain.execGetMethodForBlockchainAccount(
        jettonWallet.toString(),
        "get_wallet_data",
      );
      return Number(data.decoded?.balance ?? 0);
    } catch {
      return 0;
    }
  }

  async getBalance(): Promise<number> {
    const walletAddress = this.walletAddress;
    if (!walletAddress) throw new Error("Wallet is not connected.");

    try {
      const account = await this.client!.accounts.getAccount(walletAddress.toString());
      return Math.max(Number(account.balance), 0);
    } catch {
      return 0;
    }
  }

  async getAvailableBalance(): Promise<number> {
    const walletAddress = this.walletAddress;
    if (!walletAddress) throw new Error("Wallet is not connected.");

    try {
      const balance = await this.getBalance()
      const availableBalance =
        balance - Number(toNano(CONTRACT.RECOMMENDED_FEE_RESERVE));

      return Math.max(availableBalance, 0);
    } catch {
      return 0;
    }
  }

  async getInstantLiquidity(): Promise<number> {
    const account = await this.client!.accounts.getAccount(
      this.stakingContractAddress!.toString(),
    );

    return account.balance;
  }

  private static assertPositiveAmount(amount: bigint): void {
    if (typeof amount !== "bigint" || amount <= BigInt(0)) {
      throw new Error("Amount must be a positive bigint (in nanotons).");
    }
  }

  async stake(amount: bigint): Promise<SendTransactionResponse> {
    if (!this.walletAddress || !this.jettonWalletAddress)
      throw new Error("Tonstakers is not fully initialized.");
    Tonstakers.assertPositiveAmount(amount);

    const feeRes = toNano(CONTRACT.STAKE_FEE_RES)
    const totalAmount = amount + feeRes; // Includes transaction fee
    const payload = this.preparePayload("stake", totalAmount);
    const result = await this.sendTransaction(
      this.stakingContractAddress!,
      totalAmount,
      payload,
    );
    log(`Staked ${fromNano(amount)} TON successfully.`);
    return result;
  }

  async stakeMax(): Promise<SendTransactionResponse> {
    // getAvailableBalance() is already in nanotons — don't run it through toNano().
    const availableBalance = await this.getAvailableBalance();
    const amount = BigInt(Math.floor(availableBalance));
    if (amount <= BigInt(0)) throw new Error("Insufficient balance to stake.");
    const result = await this.stake(amount);
    log(`Staked maximum amount of ${fromNano(amount)} TON successfully.`);
    return result;
  }

  async unstake(amount: bigint): Promise<SendTransactionResponse> {
    if (!this.walletAddress || !this.jettonWalletAddress)
      throw new Error("Tonstakers is not fully initialized.");
    Tonstakers.assertPositiveAmount(amount);

    const payload = this.preparePayload("unstake", amount);
    const result = await this.sendTransaction(
      this.jettonWalletAddress,
      toNano(CONTRACT.UNSTAKE_FEE_RES),
      payload,
    ); // Includes transaction fee
    log(`Initiated unstaking of ${fromNano(amount)} tsTON.`);
    return result;
  }

  async unstakeInstant(amount: bigint): Promise<SendTransactionResponse> {
    if (!this.walletAddress || !this.jettonWalletAddress)
      throw new Error("Tonstakers is not fully initialized.");
    Tonstakers.assertPositiveAmount(amount);

    const payload = this.preparePayload("unstake", amount, false, true);
    const result = await this.sendTransaction(
      this.jettonWalletAddress,
      toNano(CONTRACT.UNSTAKE_FEE_RES),
      payload,
    ); // Includes transaction fee
    log(`Initiated instant unstaking of ${fromNano(amount)} tsTON.`);
    return result;
  }

  async unstakeBestRate(amount: bigint): Promise<SendTransactionResponse> {
    if (!this.walletAddress || !this.jettonWalletAddress)
      throw new Error("Tonstakers is not fully initialized.");
    Tonstakers.assertPositiveAmount(amount);

    const payload = this.preparePayload("unstake", amount, true);
    const result = await this.sendTransaction(
      this.jettonWalletAddress,
      toNano(CONTRACT.UNSTAKE_FEE_RES),
      payload,
    ); // Includes transaction fee
    log(`Initiated unstaking of ${fromNano(amount)} tsTON at the best rate.`);
    return result;
  }

  async getActiveWithdrawalNFTs(): Promise<NftItemWithEstimates[]> {
    if (!this.walletAddress) return [];
    return this.collectWithdrawalNFTs(this.walletAddress);
  }

  async getActiveMultisigWithdrawalNFTs(
    multisigAddress: string | Address,
  ): Promise<NftItemWithEstimates[]> {
    const owner = Tonstakers.toAddress(multisigAddress);
    return this.collectWithdrawalNFTs(owner);
  }

  private async collectWithdrawalNFTs(
    owner: Address,
  ): Promise<NftItemWithEstimates[]> {
    try {
      const withdrawalPayouts = await this.getWithdrawalPayouts();

      if (!withdrawalPayouts) {
        throw new Error("Failed to get withdrawal payouts.");
      }
      const { active_collections } = withdrawalPayouts;

      const nftPromises = active_collections.map((collection) =>
        this.getFilteredByAddressNFTs(
          collection.withdrawal_payout,
          collection.cycle_end * 1000,
          owner,
        ),
      );

      const nftResults = await Promise.all(nftPromises);
      return nftResults.flat();
    } catch (error) {
      console.error(
        "Failed to get active withdrawals:",
        error instanceof Error ? error.message : error,
      );
      throw new Error("Failed to get active withdrawals.");
    }
  }

  private async getFilteredByAddressNFTs(
    payoutAddress: string,
    endDate: number,
    owner: Address,
  ): Promise<NftItemWithEstimates[]> {
    try {
      const payoutNftCollection = await this.client.nft.getItemsFromCollection(payoutAddress);
      const endDateInSeconds = Math.floor(endDate / 1000);
      const ownerRaw = owner.toRawString();
      const filteredItems: NftItemWithEstimates[] = [];
      let itemsBeforeCount = 0;

      for (const item of payoutNftCollection.nft_items) {
        if (item.owner?.address === ownerRaw) {
          const positionBasedTime = itemsBeforeCount * TIMING.ESTIMATED_TIME_BW_TX_S;
          const estimatedPayoutTimeInSeconds = endDateInSeconds + positionBasedTime + TIMING.ESTIMATED_TIME_AFTER_ROUND_S;

          filteredItems.push({
            ...item,
            estimatedPayoutDateTime: estimatedPayoutTimeInSeconds,
            roundEndTime: endDateInSeconds,
            tsTONAmount: Number(item.metadata.name?.match(/[\d.]+/)?.[0]) || 0
          });
        }
        itemsBeforeCount++;
      }

      return filteredItems;
    } catch (error) {
      console.error("Failed to get withdrawal history:", error);
      return [];
    }
  }

  private buildStakePayload(): Cell {
    return beginCell()
      .storeUint(CONTRACT.PAYLOAD_STAKE, 32)
      .storeUint(1, 64)
      .storeUint(this.partnerCode, 64)
      .endCell();
  }

  private buildUnstakePayload(
    amount: bigint,
    ownerAddress: Address,
    waitTillRoundEnd: boolean = false,
    fillOrKill: boolean = false,
  ): Cell {
    return beginCell()
      .storeUint(CONTRACT.PAYLOAD_UNSTAKE, 32)
      .storeUint(0, 64)
      .storeCoins(amount)
      .storeAddress(ownerAddress)
      .storeMaybeRef(
        beginCell()
          .storeUint(Number(waitTillRoundEnd), 1)
          .storeUint(Number(fillOrKill), 1)
          .endCell(),
      )
      .endCell();
  }

  private preparePayload(
    operation: "stake" | "unstake",
    amount: bigint,
    waitTillRoundEnd: boolean = false,
    fillOrKill: boolean = false,
  ): string {
    const cell =
      operation === "stake"
        ? this.buildStakePayload()
        : this.buildUnstakePayload(
            amount,
            this.walletAddress!,
            waitTillRoundEnd,
            fillOrKill,
          );
    return cell.toBoc().toString("base64");
  }

  // Jetton wallet addresses are deterministic, so cache them per network.
  private jettonWalletCache = new Map<string, Promise<Address>>();

  private getJettonWalletAddress(walletAddress: Address): Promise<Address> {
    const key = `${this.isTestnet ? "t" : "m"}:${walletAddress.toRawString()}`;
    let cached = this.jettonWalletCache.get(key);
    if (!cached) {
      cached = this.fetchJettonWalletAddress(walletAddress);
      cached.catch(() => this.jettonWalletCache.delete(key));
      this.jettonWalletCache.set(key, cached);
    }
    return cached;
  }

  private async fetchJettonWalletAddress(
    walletAddress: Address,
  ): Promise<Address> {
    try {
      // Pinned rather than taken from the API response.
      const jettonMinterAddress = Address.parse(
        this.isTestnet
          ? CONTRACT.JETTON_MASTER_ADDRESS_TESTNET
          : CONTRACT.JETTON_MASTER_ADDRESS,
      );
      const responseJetton =
        await this.client.blockchain.execGetMethodForBlockchainAccount(
          jettonMinterAddress.toString(),
          "get_wallet_address",
          { args: [walletAddress.toString()] },
        );
      return Address.parse(responseJetton.decoded.jetton_wallet_address);
    } catch (error) {
      console.error(
        "Failed to get jetton wallet address:",
        error instanceof Error ? error.message : error,
      );
      throw new Error("Could not retrieve jetton wallet address.");
    }
  }

  async getMultisigData(
    multisigAddress: string | Address,
  ): Promise<MultisigData> {
    const addr = Tonstakers.toAddress(multisigAddress);
    const addrStr = addr.toString();

    const [methodResult, account] = await Promise.all([
      this.client.blockchain.execGetMethodForBlockchainAccount(
        addrStr,
        "get_multisig_data",
      ),
      this.client.accounts.getAccount(addrStr),
    ]);

    if (!methodResult.success || methodResult.exit_code !== 0) {
      throw new Error(
        `get_multisig_data failed (exit_code=${methodResult.exit_code})`,
      );
    }
    if (methodResult.stack.length < 4) {
      throw new Error("get_multisig_data returned unexpected stack");
    }

    const rawSeqno = Tonstakers.tvmNum(methodResult.stack[0]);
    const threshold = Number(Tonstakers.tvmNum(methodResult.stack[1]));
    const signers = Tonstakers.parseAddressDict(
      Tonstakers.tvmCellOpt(methodResult.stack[2]),
    );
    const proposers = Tonstakers.parseAddressDict(
      Tonstakers.tvmCellOpt(methodResult.stack[3]),
    );

    const allowArbitraryOrderSeqno = rawSeqno < BigInt(0);
    const nextOrderSeqno = allowArbitraryOrderSeqno ? null : rawSeqno;

    let signerIndex = -1;
    let proposerIndex = -1;
    if (this.walletAddress) {
      signerIndex = signers.findIndex((a) => a.equals(this.walletAddress!));
      proposerIndex = proposers.findIndex((a) =>
        a.equals(this.walletAddress!),
      );
    }

    return {
      address: addr,
      threshold,
      signers,
      proposers,
      nextOrderSeqno,
      allowArbitraryOrderSeqno,
      balance: BigInt(account.balance),
      isSigner: signerIndex >= 0,
      isProposer: proposerIndex >= 0,
      signerIndex: signerIndex >= 0 ? signerIndex : null,
      proposerIndex: proposerIndex >= 0 ? proposerIndex : null,
    };
  }

  async getMultisigPendingOrders(
    multisigAddress: string | Address,
    options?: { limit?: number; includeExpired?: boolean },
  ): Promise<MultisigOrderInfo[]> {
    const addr = Tonstakers.toAddress(multisigAddress);
    const limit = options?.limit ?? MULTISIG.TX_LOOKUP_DEFAULT_LIMIT;
    const includeExpired = options?.includeExpired ?? false;

    const txs = await this.client.blockchain.getBlockchainAccountTransactions(
      addr.toString(),
      { limit },
    );

    const orderAddrs = new Set<string>();
    const initOp = `0x${MULTISIG.OP_ORDER_INIT.toString(16)}`;
    for (const tx of txs.transactions) {
      for (const out of tx.out_msgs) {
        if (out.op_code?.toLowerCase() !== initOp) continue;
        const dst = out.destination?.address;
        if (dst) orderAddrs.add(dst);
      }
    }

    const orders = await Promise.all(
      Array.from(orderAddrs).map((orderAddrRaw) =>
        this.readOrderData(orderAddrRaw, addr).catch(() => null),
      ),
    );

    return orders
      .filter((o): o is MultisigOrderInfo => o !== null)
      .filter((o) => !o.executed)
      .filter((o) => includeExpired || !o.expired)
      .sort((a, b) => (a.seqno < b.seqno ? 1 : -1));
  }

  async createStakeOrder(
    multisigAddress: string | Address,
    amount: bigint,
    options: MultisigOrderOptions = {},
  ): Promise<SendTransactionResponse> {
    if (!this.stakingContractAddress) {
      throw new Error("Staking contract address not set.");
    }
    Tonstakers.assertPositiveAmount(amount);
    const data = await this.getMultisigData(multisigAddress);
    const innerValue = amount + toNano(CONTRACT.STAKE_FEE_RES);
    const action = this.buildMultisigSendAction(
      this.stakingContractAddress,
      innerValue,
      this.buildStakePayload(),
    );
    return this.submitMultisigOrder(data, [action], options);
  }

  async approveMultisigOrder(
    orderAddress: string | Address,
    options?: {
      signerIndex?: number;
      queryId?: bigint;
      value?: bigint;
      /** If set, the order must belong to this multisig. Recommended. */
      multisigAddress?: string | Address;
    },
  ): Promise<SendTransactionResponse> {
    const walletAddress = this.walletAddress;
    if (!walletAddress) throw new Error("Wallet is not connected.");
    const addr = Tonstakers.toAddress(orderAddress);
    const expectedMultisig = options?.multisigAddress
      ? Tonstakers.toAddress(options.multisigAddress)
      : undefined;

    // Always verify the order on-chain before sending TON to it, so an
    // arbitrary contract posing as an order can't collect the approve fee.
    const order = await this.readOrderData(addr.toString(), expectedMultisig);
    if (!order) throw new Error("Order not found or could not be verified.");
    if (order.executed) throw new Error("Order is already executed.");
    if (order.expired) throw new Error("Order is expired.");

    const signerIdx = options?.signerIndex ?? order.signerIndex;
    if (
      signerIdx === null ||
      !order.signers[signerIdx]?.equals(walletAddress)
    ) {
      throw new Error("Connected wallet is not a signer for this order.");
    }

    const queryId = options?.queryId ?? BigInt(0);
    const body = beginCell()
      .storeUint(MULTISIG.OP_ORDER_APPROVE, 32)
      .storeUint(queryId, 64)
      .storeUint(signerIdx, 8)
      .endCell();

    const value = options?.value ?? toNano("0.1");
    return this.sendTransaction(addr, value, body.toBoc().toString("base64"));
  }

  async createUnstakeOrder(
    multisigAddress: string | Address,
    amount: bigint,
    options: MultisigUnstakeOrderOptions = {},
  ): Promise<SendTransactionResponse> {
    Tonstakers.assertPositiveAmount(amount);
    const data = await this.getMultisigData(multisigAddress);
    const multisigJettonWallet = await this.getJettonWalletAddress(data.address);
    const action = this.buildMultisigSendAction(
      multisigJettonWallet,
      toNano(CONTRACT.UNSTAKE_FEE_RES),
      this.buildUnstakePayload(
        amount,
        data.address,
        options.waitTillRoundEnd ?? false,
        options.fillOrKill ?? false,
      ),
    );
    return this.submitMultisigOrder(data, [action], options);
  }

  private async submitMultisigOrder(
    data: MultisigData,
    actions: Cell[],
    options: MultisigOrderOptions,
  ): Promise<SendTransactionResponse> {
    let isSigner: boolean;
    let addrIdx: number;
    if (data.isSigner) {
      isSigner = true;
      addrIdx = data.signerIndex!;
    } else if (data.isProposer) {
      isSigner = false;
      addrIdx = data.proposerIndex!;
    } else {
      throw new Error(
        "Connected wallet is not a signer or proposer of this multisig.",
      );
    }

    const expirationDate =
      options.expirationDate ??
      Math.floor(Date.now() / 1000) + MULTISIG.DEFAULT_EXPIRATION_SECONDS;
    const orderSeqno =
      options.orderSeqno ??
      (data.allowArbitraryOrderSeqno
        ? Tonstakers.randomUint256()
        : MULTISIG.ARBITRARY_SEQNO);
    const queryId = options.queryId ?? BigInt(0);
    const actionsCell = Tonstakers.buildOrderActionsCell(actions);

    let deployValue: bigint;
    if (options.valueForDeploy !== undefined) {
      deployValue = options.valueForDeploy;
    } else {
      deployValue = await this.estimateOrderValue(
        data.address,
        actionsCell,
        expirationDate,
      );
    }

    const body = beginCell()
      .storeUint(MULTISIG.OP_NEW_ORDER, 32)
      .storeUint(queryId, 64)
      .storeUint(orderSeqno, 256)
      .storeBit(isSigner)
      .storeUint(addrIdx, 8)
      .storeUint(expirationDate, 48)
      .storeRef(actionsCell)
      .endCell();

    return this.sendTransaction(
      data.address,
      deployValue,
      body.toBoc().toString("base64"),
    );
  }

  private async estimateOrderValue(
    multisigAddress: Address,
    actionsCell: Cell,
    expirationDate: number,
  ): Promise<bigint> {
    const fallback = toNano(MULTISIG.DEFAULT_DEPLOY_VALUE);
    try {
      const res = await this.client.blockchain.execGetMethodForBlockchainAccount(
        multisigAddress.toString(),
        "get_order_estimate",
        {
          args: [
            actionsCell.toBoc().toString("base64"),
            expirationDate.toString(),
          ],
        },
      );
      if (!res.success || res.exit_code !== 0 || res.stack.length < 1) {
        return fallback;
      }
      const estimate = Tonstakers.tvmNum(res.stack[0]);
      if (estimate <= BigInt(0)) return fallback;
      // 20% buffer on top of the contract's minimum, capped by a hard floor of
      // 0.05 TON so tiny estimates still leave room for forward fees.
      const withBuffer = (estimate * BigInt(120)) / BigInt(100);
      const minFloor = estimate + toNano("0.05");
      return withBuffer > minFloor ? withBuffer : minFloor;
    } catch {
      return fallback;
    }
  }

  private buildMultisigSendAction(
    to: Address,
    value: bigint,
    body: Cell,
    sendMode: SendMode = SendMode.PAY_GAS_SEPARATELY,
  ): Cell {
    const msg = internal({ to, value, bounce: true, body });
    const msgCell = beginCell().store(storeMessageRelaxed(msg)).endCell();
    return beginCell()
      .storeUint(MULTISIG.ACTION_SEND_MESSAGE, 32)
      .storeUint(sendMode, 8)
      .storeRef(msgCell)
      .endCell();
  }

  private static buildOrderActionsCell(actions: Cell[]): Cell {
    if (actions.length === 0 || actions.length > 255) {
      throw new Error("Action count must be in [1, 255]");
    }
    const dict = Dictionary.empty(
      Dictionary.Keys.Uint(8),
      Dictionary.Values.Cell(),
    );
    actions.forEach((a, i) => dict.set(i, a));
    return beginCell().storeDictDirect(dict).endCell();
  }

  /**
   * Reads an order and checks it is a genuine order of its multisig
   * (address matches multisig.get_order_address(seqno)). Returns null if the
   * order can't be read or verified, or belongs to a different multisig than
   * `expectedMultisig`.
   */
  private async readOrderData(
    orderAddrRaw: string,
    expectedMultisig?: Address,
  ): Promise<MultisigOrderInfo | null> {
    const res = await this.client.blockchain.execGetMethodForBlockchainAccount(
      orderAddrRaw,
      "get_order_data",
    );
    if (!res.success || res.exit_code !== 0) return null;
    if (res.stack.length < 8) return null;

    const multisig = Tonstakers.tvmAddress(res.stack[0]);
    const seqno = Tonstakers.tvmNum(res.stack[1]);
    const thresholdOpt = Tonstakers.tvmNumOpt(res.stack[2]);
    if (thresholdOpt === null) return null;
    const ZERO = BigInt(0);
    const ONE = BigInt(1);
    const executed = (Tonstakers.tvmNumOpt(res.stack[3]) ?? ZERO) !== ZERO;
    const signers = Tonstakers.parseAddressDict(
      Tonstakers.tvmCellOpt(res.stack[4]),
    );
    const approvalsMask = Tonstakers.tvmNumOpt(res.stack[5]) ?? ZERO;
    const approvalsNum = Number(Tonstakers.tvmNumOpt(res.stack[6]) ?? ZERO);
    const expirationDate = Number(Tonstakers.tvmNumOpt(res.stack[7]) ?? ZERO);
    const orderCell =
      res.stack.length > 8 ? Tonstakers.tvmCellOpt(res.stack[8]) : null;

    if (expectedMultisig && !multisig.equals(expectedMultisig)) return null;
    const orderAddress = Address.parse(orderAddrRaw);
    if (!(await this.isGenuineOrder(multisig, seqno, orderAddress))) {
      return null;
    }

    const approvals: boolean[] = [];
    for (let i = 0; i < signers.length; i++) {
      approvals.push(((approvalsMask >> BigInt(i)) & ONE) === ONE);
    }

    let signerIndex: number | null = null;
    let canApprove = false;
    if (this.walletAddress) {
      const idx = signers.findIndex((a) => a.equals(this.walletAddress!));
      if (idx >= 0) {
        signerIndex = idx;
        canApprove = !executed && !approvals[idx];
      }
    }

    const action = orderCell
      ? await this.parseOrderAction(orderCell, multisig)
      : null;

    const now = Math.floor(Date.now() / 1000);
    return {
      orderAddress,
      multisigAddress: multisig,
      seqno,
      threshold: Number(thresholdOpt),
      approvalsNum,
      approvalsMask,
      approvals,
      signers,
      expirationDate,
      executed,
      expired: expirationDate > 0 && expirationDate < now,
      canApprove,
      signerIndex,
      action,
      actions: Tonstakers.describeOrderActions(orderCell, multisig),
    };
  }

  private async isGenuineOrder(
    multisig: Address,
    seqno: bigint,
    orderAddress: Address,
  ): Promise<boolean> {
    try {
      const res = await this.client.blockchain.execGetMethodForBlockchainAccount(
        multisig.toString(),
        "get_order_address",
        // Hex: the API rejects a long number in decimal.
        { args: [`0x${seqno.toString(16)}`] },
      );
      if (!res.success || res.exit_code !== 0 || res.stack.length < 1) {
        return false;
      }
      return Tonstakers.tvmAddress(res.stack[0]).equals(orderAddress);
    } catch {
      return false;
    }
  }

  /**
   * Returns the action cells in the order the multisig runs them. Throws if a
   * part of the order can't be read.
   */
  private static loadOrderActions(orderCell: Cell): Cell[] {
    if (!Tonstakers.isReadableDict(orderCell, 8)) {
      throw new Error("The order has parts that can't be read.");
    }
    const dict = Dictionary.loadDirect(
      Dictionary.Keys.Uint(8),
      Dictionary.Values.Cell(),
      orderCell,
    );
    return [...dict.keys()].sort((a, b) => a - b).map((k) => dict.get(k)!);
  }

  /**
   * Dictionary.loadDirect skips exotic branches silently and has no limit of
   * depth, so check the tree first: a fork has two refs, an action has one, and
   * there are no more levels of forks than bits in the key.
   */
  private static isReadableDict(node: Cell, keyBits: number): boolean {
    if (node.isExotic || node.refs.length > 2) return false;
    if (node.refs.length < 2) return true;
    return (
      keyBits > 0 &&
      node.refs.every((r) => Tonstakers.isReadableDict(r, keyBits - 1))
    );
  }

  private static describeOrderActions(
    orderCell: Cell | null,
    multisig: Address,
  ): MultisigOrderActionDetails[] {
    try {
      return Tonstakers.loadOrderActions(orderCell!).map((action) =>
        Tonstakers.describeOrderAction(action, multisig),
      );
    } catch {
      return [Tonstakers.unknownOrderAction(orderCell)];
    }
  }

  private static describeOrderAction(
    action: Cell,
    multisig: Address,
  ): MultisigOrderActionDetails {
    const unknown = Tonstakers.unknownOrderAction(action);
    try {
      const slice = action.beginParse();
      const op = slice.loadUint(32);
      if (op === MULTISIG.ACTION_UPDATE_PARAMS) {
        return { ...unknown, type: "update_params" };
      }
      if (op !== MULTISIG.ACTION_SEND_MESSAGE) return unknown;
      const sendMode = slice.loadUint(8);
      const { info, body } = loadMessageRelaxed(slice.loadRef().beginParse());
      if (info.type !== "internal") return unknown;
      if (info.value.other && info.value.other.size > 0) return unknown;
      if (info.dest.equals(multisig) && body.bits.length >= 32) {
        const bodyOp = body.beginParse().loadUint(32);
        if (bodyOp === MULTISIG.OP_EXECUTE_INTERNAL) return unknown;
      }
      const carriesRest =
        sendMode &
        (SendMode.CARRY_ALL_REMAINING_BALANCE |
          SendMode.CARRY_ALL_REMAINING_INCOMING_VALUE);
      return {
        ...unknown,
        type: "message",
        destination: info.dest,
        amount: carriesRest ? null : info.value.coins,
        sendMode,
      };
    } catch {
      return unknown;
    }
  }

  private static unknownOrderAction(
    cell: Cell | null,
  ): MultisigOrderActionDetails {
    return {
      type: "unknown",
      destination: null,
      amount: null,
      sendMode: null,
      raw: cell && cell.toBoc().toString("base64"),
    };
  }

  /**
   * Describes an order only if it has exactly the shape the SDK itself
   * builds: a single send-message action to the staking contract (stake) or
   * to the multisig's own tsTON wallet with the multisig as response address
   * (unstake). Anything else returns null so the UI can't mislabel an order
   * that actually moves funds elsewhere.
   */
  private async parseOrderAction(
    orderCell: Cell,
    multisig: Address,
  ): Promise<MultisigOrderAction | null> {
    try {
      const actions = Tonstakers.loadOrderActions(orderCell);
      if (actions.length !== 1) return null;

      const slice = actions[0].beginParse();
      if (slice.loadUint(32) !== MULTISIG.ACTION_SEND_MESSAGE) return null;
      if (slice.loadUint(8) !== SendMode.PAY_GAS_SEPARATELY) return null;
      const msgCell = slice.loadRef();
      if (slice.remainingBits !== 0 || slice.remainingRefs !== 0) return null;

      const msg = loadMessageRelaxed(msgCell.beginParse());
      if (msg.info.type !== "internal") return null;
      if (!msg.info.bounce) return null; // a refused stake would not come back
      if (msg.init) return null;
      if (msg.info.value.other && msg.info.value.other.size > 0) return null;
      const dest = msg.info.dest;
      const innerValue = msg.info.value.coins;

      const bodySlice = msg.body.beginParse();
      if (bodySlice.remainingBits < 32) return null;
      const bodyOp = bodySlice.loadUint(32);

      if (bodyOp === CONTRACT.PAYLOAD_STAKE) {
        if (
          !this.stakingContractAddress ||
          !dest.equals(this.stakingContractAddress)
        ) {
          return null;
        }
        const amount = innerValue - toNano(CONTRACT.STAKE_FEE_RES);
        if (amount <= BigInt(0)) return null;
        return { kind: "stake", amount };
      }

      if (bodyOp === CONTRACT.PAYLOAD_UNSTAKE) {
        // Anything above the fee would leave without being mentioned.
        if (innerValue > toNano(CONTRACT.UNSTAKE_FEE_RES)) return null;
        bodySlice.loadUint(64); // query_id
        const amount = bodySlice.loadCoins();
        const responseAddress = bodySlice.loadMaybeAddress();
        if (!responseAddress || !responseAddress.equals(multisig)) return null;
        const multisigJettonWallet = await this.getJettonWalletAddress(multisig);
        if (!dest.equals(multisigJettonWallet)) return null;
        return { kind: "unstake", amount };
      }

      return null;
    } catch {
      return null;
    }
  }

  private static toAddress(addr: string | Address): Address {
    return typeof addr === "string" ? Address.parse(addr) : addr;
  }

  private static randomUint256(): bigint {
    const bytes = new Uint8Array(32);
    const g = globalThis as any;
    if (!g.crypto?.getRandomValues) {
      throw new Error(
        "Secure random generator (crypto.getRandomValues) is not available.",
      );
    }
    g.crypto.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return BigInt("0x" + hex);
  }

  private static parseTvmNumber(s: string): bigint {
    if (s.startsWith("-")) return -BigInt(s.slice(1));
    return BigInt(s);
  }

  private static tvmNum(item: TvmStackRecord): bigint {
    if (item.num !== undefined) return Tonstakers.parseTvmNumber(item.num);
    throw new Error(`Expected num stack item, got ${item.type}`);
  }

  private static tvmNumOpt(item: TvmStackRecord): bigint | null {
    if (item.type === "null" || item.type === "nan") return null;
    if (item.num !== undefined) return Tonstakers.parseTvmNumber(item.num);
    return null;
  }

  private static tvmCellOpt(item: TvmStackRecord): Cell | null {
    if (item.type === "null") return null;
    const hex = item.cell ?? item.slice;
    if (!hex) return null;
    return Cell.fromBoc(Buffer.from(hex, "hex"))[0];
  }

  private static tvmAddress(item: TvmStackRecord): Address {
    const cell = Tonstakers.tvmCellOpt(item);
    if (!cell) throw new Error("Address expected in stack");
    return cell.beginParse().loadAddress();
  }

  private static parseAddressDict(cell: Cell | null): Address[] {
    if (!cell) return [];
    const dict = Dictionary.loadDirect(
      Dictionary.Keys.Uint(8),
      Dictionary.Values.Address(),
      cell,
    );
    const keys = [...dict.keys()].sort((a, b) => a - b);
    return keys.map((k) => dict.get(k)!);
  }

  private sendTransaction(
    address: Address,
    amount: bigint,
    payload: string,
  ): Promise<SendTransactionResponse> {
    // TonConnect expects validUntil as a unix timestamp in seconds.
    const validUntil = Math.floor((Date.now() + TIMING.TIMEOUT) / 1000);
    const transaction: TransactionDetails = {
      validUntil,
      messages: [
        {
          address: address.toString({
            urlSafe: true,
            bounceable: true,
          }),
          amount: amount.toString(),
          payload,
        },
      ],
    };
    return this.connector.sendTransaction(transaction);
  }
}

export { Tonstakers };