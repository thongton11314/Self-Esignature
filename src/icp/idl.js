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
  return IDL.Service({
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
