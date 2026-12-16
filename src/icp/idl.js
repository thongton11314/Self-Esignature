// Candid interface of the `signatures` canister (shared log and personal spaces) (backend/signatures.did).
// Keep in step with that file; scripts/icp-smoke-test.mjs checks it against a live canister.
export const idlFactory = ({ IDL }) => {
  const Attestation = IDL.Record({
    id: IDL.Nat,
    signer: IDL.Principal,
    documentHash: IDL.Vec(IDL.Nat8),
    originalHash: IDL.Opt(IDL.Vec(IDL.Nat8)),
    timestamp: IDL.Int,
  });
  const AttestError = IDL.Variant({
    anonymousCaller: IDL.Null,
    notOwner: IDL.Null,
    invalidHash: IDL.Text,
    rateLimited: IDL.Record({ retryAfterSeconds: IDL.Nat }),
  });
  const Stats = IDL.Record({ total: IDL.Nat, signers: IDL.Nat });
  const ImageKind = IDL.Variant({ signature: IDL.Null, initials: IDL.Null });
  const Image = IDL.Record({ data: IDL.Vec(IDL.Nat8), mime: IDL.Text, updatedAt: IDL.Int });
  const Info = IDL.Record({ owner: IDL.Opt(IDL.Principal), total: IDL.Nat, signers: IDL.Nat, hasSignature: IDL.Bool });
  const ProfileError = IDL.Variant({ notOwner: IDL.Null, tooLarge: IDL.Record({ maxBytes: IDL.Nat }), badMime: IDL.Null });
  const ClaimError = IDL.Variant({ alreadyOwned: IDL.Principal, notController: IDL.Null });
  const RegisterError = IDL.Variant({ anonymousCaller: IDL.Null, notYourSpace: IDL.Null, unreachable: IDL.Text });
  // Send for signature (see backend/src/requests.rs).
  const LinkAuth = IDL.Record({ slot: IDL.Nat, secret: IDL.Vec(IDL.Nat8) });
  const Status = IDL.Variant({ draft: IDL.Null, open: IDL.Null, completed: IDL.Null, declined: IDL.Null, revoked: IDL.Null, expired: IDL.Null });
  const SlotView = IDL.Record({
    slot: IDL.Nat,
    order: IDL.Nat,
    state: IDL.Variant({ pending: IDL.Null, signed: IDL.Null, declined: IDL.Null }),
    at: IDL.Opt(IDL.Int),
    by: IDL.Opt(IDL.Principal),
    hash: IDL.Opt(IDL.Vec(IDL.Nat8)),
    boundTo: IDL.Opt(IDL.Principal),
    opened: IDL.Bool,
    hasCode: IDL.Bool,
    codeLocked: IDL.Bool,
  });
  const RequestView = IDL.Record({
    id: IDL.Nat,
    status: Status,
    createdAt: IDL.Int,
    expiresAt: IDL.Int,
    originalHash: IDL.Vec(IDL.Nat8),
    currentHash: IDL.Vec(IDL.Nat8),
    version: IDL.Nat,
    size: IDL.Nat,
    chunkCount: IDL.Nat,
    hasDocument: IDL.Bool,
    meta: IDL.Vec(IDL.Nat8),
    signers: IDL.Vec(SlotView),
    you: IDL.Opt(IDL.Nat),
    yourTurn: IDL.Bool,
  });
  const RequestSummary = IDL.Record({
    id: IDL.Nat,
    status: Status,
    createdAt: IDL.Int,
    expiresAt: IDL.Int,
    signed: IDL.Nat,
    signers: IDL.Nat,
    meta: IDL.Vec(IDL.Nat8),
  });
  const RequestError = IDL.Variant({
    notOwner: IDL.Null,
    notFound: IDL.Null,
    badLink: IDL.Null,
    expired: IDL.Null,
    closed: IDL.Null,
    notYourTurn: IDL.Null,
    alreadySigned: IDL.Null,
    wrongSigner: IDL.Null,
    signInRequired: IDL.Null,
    staleVersion: IDL.Record({ current: IDL.Nat }),
    incomplete: IDL.Record({ missing: IDL.Nat }),
    tooLarge: IDL.Record({ maxBytes: IDL.Nat }),
    rateLimited: IDL.Record({ retryAfterSeconds: IDL.Nat }),
    invalid: IDL.Text,
    wrongCode: IDL.Record({ attemptsLeft: IDL.Nat }),
    codeLocked: IDL.Null,
    mailFailed: IDL.Text,
  });
  const EventKind = IDL.Variant({
    created: IDL.Null,
    sent: IDL.Null,
    opened: IDL.Null,
    viewed: IDL.Null,
    signed: IDL.Null,
    declined: IDL.Null,
    completed: IDL.Null,
    revoked: IDL.Null,
    linkReplaced: IDL.Null,
    extended: IDL.Null,
    documentDeleted: IDL.Null,
    wrongCode: IDL.Null,
    unlocked: IDL.Null,
    invited: IDL.Null,
  });
  const Event = IDL.Record({
    at: IDL.Int,
    kind: EventKind,
    slot: IDL.Opt(IDL.Nat),
    by: IDL.Opt(IDL.Principal),
    hash: IDL.Opt(IDL.Vec(IDL.Nat8)),
    version: IDL.Nat,
  });
  const CodeLock = IDL.Record({ verifier: IDL.Vec(IDL.Nat8), wrappedKey: IDL.Vec(IDL.Nat8) });
  const MailerKind = IDL.Variant({ resend: IDL.Null, webhook: IDL.Null });
  const MailerConfig = IDL.Record({ kind: MailerKind, url: IDL.Text, apiKey: IDL.Text, from: IDL.Text, appUrl: IDL.Opt(IDL.Text) });
  const MailerInfo = IDL.Record({ kind: MailerKind, url: IDL.Text, from: IDL.Text, appUrl: IDL.Opt(IDL.Text) });
  const Invite = IDL.Record({ to: IDL.Text, subject: IDL.Text, text: IDL.Text });
  const NewRequest = IDL.Record({
    originalHash: IDL.Vec(IDL.Nat8),
    size: IDL.Nat,
    chunkCount: IDL.Nat,
    meta: IDL.Vec(IDL.Nat8),
    expiresAt: IDL.Int,
    signers: IDL.Vec(IDL.Record({ order: IDL.Nat, secretHash: IDL.Vec(IDL.Nat8), expected: IDL.Opt(IDL.Principal), code: IDL.Opt(CodeLock) })),
  });
  const CallCost = IDL.Record({ method: IDL.Text, calls: IDL.Nat, totalInstructions: IDL.Nat, maxInstructions: IDL.Nat });
  const R = (ok) => IDL.Variant({ ok, err: RequestError });
  return IDL.Service({
    createRequest: IDL.Func([NewRequest], [R(IDL.Nat)], []),
    putChunk: IDL.Func([IDL.Nat, IDL.Opt(LinkAuth), IDL.Nat, IDL.Nat, IDL.Vec(IDL.Nat8)], [R(IDL.Null)], []),
    sendRequest: IDL.Func([IDL.Nat], [R(RequestView)], []),
    revokeRequest: IDL.Func([IDL.Nat], [R(IDL.Null)], []),
    replaceLink: IDL.Func([IDL.Nat, IDL.Nat, IDL.Vec(IDL.Nat8), IDL.Opt(CodeLock)], [R(IDL.Null)], []),
    unlockKey: IDL.Func([IDL.Nat, LinkAuth, IDL.Vec(IDL.Nat8)], [R(IDL.Vec(IDL.Nat8))], []),
    // Email invites through an outside email service (keyless, coded links only).
    setMailer: IDL.Func([IDL.Opt(MailerConfig)], [R(IDL.Null)], []),
    mailer: IDL.Func([], [IDL.Opt(MailerInfo)], ['query']),
    sendInvite: IDL.Func([IDL.Nat, IDL.Nat, Invite], [R(IDL.Null)], []),
    extendRequest: IDL.Func([IDL.Nat, IDL.Int], [R(IDL.Null)], []),
    deleteDocument: IDL.Func([IDL.Nat], [R(IDL.Null)], []),
    listRequests: IDL.Func([IDL.Nat, IDL.Nat], [IDL.Vec(RequestSummary)], ['query']),
    openRequest: IDL.Func([IDL.Nat, IDL.Opt(LinkAuth)], [R(RequestView)], ['query']),
    getChunk: IDL.Func([IDL.Nat, IDL.Opt(LinkAuth), IDL.Nat], [R(IDL.Vec(IDL.Nat8))], ['query']),
    auditTrail: IDL.Func([IDL.Nat, IDL.Opt(LinkAuth)], [R(IDL.Vec(Event))], ['query']),
    recordOpen: IDL.Func([IDL.Nat, LinkAuth], [R(RequestView)], []),
    signRequest: IDL.Func([IDL.Nat, LinkAuth, IDL.Nat, IDL.Vec(IDL.Nat8)], [R(Attestation)], []),
    declineRequest: IDL.Func([IDL.Nat, LinkAuth], [R(IDL.Null)], []),
    callCosts: IDL.Func([], [IDL.Vec(CallCost)], ['query']),
    // The free community canister: public balance, and what the caller may still do today.
    balance: IDL.Func([], [IDL.Nat], ['query']),
    freeQuota: IDL.Func([], [IDL.Record({ community: IDL.Bool, signaturesLeft: IDL.Nat, requestsLeft: IDL.Nat, resetsInSeconds: IDL.Nat })], ['query']),
    attest: IDL.Func([IDL.Vec(IDL.Nat8), IDL.Opt(IDL.Vec(IDL.Nat8))], [IDL.Variant({ ok: Attestation, err: AttestError })], []),
    getAttestation: IDL.Func([IDL.Nat], [IDL.Opt(Attestation)], ['query']),
    findByHash: IDL.Func([IDL.Vec(IDL.Nat8), IDL.Nat, IDL.Nat], [IDL.Vec(Attestation)], ['query']),
    listBySigner: IDL.Func([IDL.Principal, IDL.Nat, IDL.Nat], [IDL.Vec(Attestation)], ['query']),
    stats: IDL.Func([], [Stats], ['query']),
    whoami: IDL.Func([], [IDL.Principal], ['query']),
    claim: IDL.Func([], [IDL.Variant({ ok: IDL.Principal, err: ClaimError })], []),
    owner: IDL.Func([], [IDL.Opt(IDL.Principal)], ['query']),
    info: IDL.Func([], [Info], ['query']),
    setImage: IDL.Func([ImageKind, IDL.Opt(IDL.Record({ data: IDL.Vec(IDL.Nat8), mime: IDL.Text }))], [IDL.Variant({ ok: IDL.Null, err: ProfileError })], []),
    getImage: IDL.Func([ImageKind], [IDL.Opt(Image)], ['query']),
    registerSpace: IDL.Func([IDL.Principal], [IDL.Variant({ ok: IDL.Null, err: RegisterError })], []),
    mySpace: IDL.Func([], [IDL.Opt(IDL.Principal)], ['query']),
    spaceOf: IDL.Func([IDL.Principal], [IDL.Opt(IDL.Principal)], ['query']),
  });
};
