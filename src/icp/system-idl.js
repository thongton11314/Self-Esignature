// The parts of the Internet Computer's system canisters this app uses.

// Cycles ledger: holds a person's cycles before they go into a canister.
export const cyclesLedgerIdl = ({ IDL }) => {
  const Account = IDL.Record({ owner: IDL.Principal, subaccount: IDL.Opt(IDL.Vec(IDL.Nat8)) });
  const CanisterSettings = IDL.Record({
    controllers: IDL.Opt(IDL.Vec(IDL.Principal)),
    compute_allocation: IDL.Opt(IDL.Nat),
    memory_allocation: IDL.Opt(IDL.Nat),
    freezing_threshold: IDL.Opt(IDL.Nat),
    reserved_cycles_limit: IDL.Opt(IDL.Nat),
    wasm_memory_limit: IDL.Opt(IDL.Nat),
    wasm_memory_threshold: IDL.Opt(IDL.Nat),
    log_visibility: IDL.Opt(IDL.Variant({ controllers: IDL.Null, public: IDL.Null, allowed_viewers: IDL.Vec(IDL.Principal) })),
    environment_variables: IDL.Opt(IDL.Vec(IDL.Record({ name: IDL.Text, value: IDL.Text }))),
  });
  const SubnetSelection = IDL.Variant({
    Subnet: IDL.Record({ subnet: IDL.Principal }),
    Filter: IDL.Record({ subnet_type: IDL.Opt(IDL.Text) }),
  });
  const GenericError = IDL.Record({ message: IDL.Text, error_code: IDL.Nat });
  const CreateCanisterError = IDL.Variant({
    InsufficientFunds: IDL.Record({ balance: IDL.Nat }),
    TooOld: IDL.Null,
    CreatedInFuture: IDL.Record({ ledger_time: IDL.Nat64 }),
    TemporarilyUnavailable: IDL.Null,
    Duplicate: IDL.Record({ duplicate_of: IDL.Nat, canister_id: IDL.Opt(IDL.Principal) }),
    FailedToCreate: IDL.Record({ fee_block: IDL.Opt(IDL.Nat), refund_block: IDL.Opt(IDL.Nat), error: IDL.Text }),
    GenericError,
  });
  const WithdrawError = IDL.Variant({
    GenericError,
    TemporarilyUnavailable: IDL.Null,
    FailedToWithdraw: IDL.Record({ fee_block: IDL.Opt(IDL.Nat), rejection_code: IDL.Variant({ NoError: IDL.Null, CanisterError: IDL.Null, SysTransient: IDL.Null, DestinationInvalid: IDL.Null, Unknown: IDL.Null, SysFatal: IDL.Null, CanisterReject: IDL.Null }), rejection_reason: IDL.Text }),
    Duplicate: IDL.Record({ duplicate_of: IDL.Nat }),
    BadFee: IDL.Record({ expected_fee: IDL.Nat }),
    InvalidReceiver: IDL.Record({ receiver: IDL.Principal }),
    CreatedInFuture: IDL.Record({ ledger_time: IDL.Nat64 }),
    TooOld: IDL.Null,
    InsufficientFunds: IDL.Record({ balance: IDL.Nat }),
  });
  return IDL.Service({
    icrc1_balance_of: IDL.Func([Account], [IDL.Nat], ['query']),
    create_canister: IDL.Func(
      [IDL.Record({
        from_subaccount: IDL.Opt(IDL.Vec(IDL.Nat8)),
        created_at_time: IDL.Opt(IDL.Nat64),
        amount: IDL.Nat,
        creation_args: IDL.Opt(IDL.Record({ settings: IDL.Opt(CanisterSettings), subnet_selection: IDL.Opt(SubnetSelection) })),
      })],
      [IDL.Variant({ Ok: IDL.Record({ block_id: IDL.Nat, canister_id: IDL.Principal }), Err: CreateCanisterError })],
      [],
    ),
    withdraw: IDL.Func(
      [IDL.Record({ amount: IDL.Nat, from_subaccount: IDL.Opt(IDL.Vec(IDL.Nat8)), to: IDL.Principal, created_at_time: IDL.Opt(IDL.Nat64) })],
      [IDL.Variant({ Ok: IDL.Nat, Err: WithdrawError })],
      [],
    ),
  });
};

// Management canister: install code and read the status of canisters you control.
export const managementIdl = ({ IDL }) =>
  IDL.Service({
    install_code: IDL.Func(
      [IDL.Record({
        mode: IDL.Variant({ install: IDL.Null, reinstall: IDL.Null, upgrade: IDL.Opt(IDL.Record({ skip_pre_upgrade: IDL.Opt(IDL.Bool), wasm_memory_persistence: IDL.Opt(IDL.Variant({ keep: IDL.Null, replace: IDL.Null })) })) }),
        canister_id: IDL.Principal,
        wasm_module: IDL.Vec(IDL.Nat8),
        arg: IDL.Vec(IDL.Nat8),
        sender_canister_version: IDL.Opt(IDL.Nat64),
      })],
      [],
      [],
    ),
    canister_status: IDL.Func(
      [IDL.Record({ canister_id: IDL.Principal })],
      [IDL.Record({
        status: IDL.Variant({ running: IDL.Null, stopping: IDL.Null, stopped: IDL.Null }),
        memory_size: IDL.Nat,
        cycles: IDL.Nat,
        idle_cycles_burned_per_day: IDL.Nat,
        module_hash: IDL.Opt(IDL.Vec(IDL.Nat8)),
      })],
      [],
    ),
  });

// CyclePay (DFINITY): buy cycles by card. Trimmed from icp-cli's cycles_gateway.did.
export const cyclePayIdl = ({ IDL }) => {
  const OrderStatusView = IDL.Record({
    order_id: IDL.Text,
    status: IDL.Variant({ AwaitingPayment: IDL.Null, PaymentPending: IDL.Null, Processing: IDL.Null, Delivered: IDL.Null, NeedsReview: IDL.Null, Refunding: IDL.Null, Refunded: IDL.Null, RefundOwed: IDL.Null }),
    net_usd_cents: IDL.Nat64,
    paid_usd_cents: IDL.Opt(IDL.Nat64),
    cycles_delivered: IDL.Opt(IDL.Nat64),
    detail: IDL.Opt(IDL.Text),
  });
  return IDL.Service({
    get_xdr_rate_status: IDL.Func([], [IDL.Record({ xdr_usd_x10000: IDL.Nat64, stale: IDL.Bool, age_seconds: IDL.Opt(IDL.Nat64) })], ['query']),
    create_order: IDL.Func(
      [IDL.Record({
        destination: IDL.Variant({ Canister: IDL.Principal, Ledger: IDL.Null }),
        beneficiary: IDL.Opt(IDL.Principal),
        project_id: IDL.Opt(IDL.Text),
        amount_usd_cents: IDL.Nat64,
        confirm_system_canister: IDL.Opt(IDL.Bool),
      })],
      [IDL.Variant({
        Ok: IDL.Record({ order_id: IDL.Text, amount_usd_cents: IDL.Nat64, net_usd_cents: IDL.Nat64, payment_url: IDL.Text, expires_at: IDL.Nat64 }),
        Err: IDL.Record({ code: IDL.Text, message: IDL.Text }),
      })],
      [],
    ),
    order_status: IDL.Func([IDL.Text], [IDL.Opt(OrderStatusView)], ['query']),
  });
};

// Cycles Minting Canister: the network's own ICP -> cycles rate (1 XDR = 1T cycles).
export const cmcIdl = ({ IDL }) =>
  IDL.Service({
    get_icp_xdr_conversion_rate: IDL.Func(
      [],
      [IDL.Record({
        data: IDL.Record({ timestamp_seconds: IDL.Nat64, xdr_permyriad_per_icp: IDL.Nat64 }),
        hash_tree: IDL.Vec(IDL.Nat8),
        certificate: IDL.Vec(IDL.Nat8),
      })],
      ['query'],
    ),
  });
