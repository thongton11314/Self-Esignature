// Candid interface of the `signatures` canister (backend/signatures.did).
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
    invalidHash: IDL.Text,
    rateLimited: IDL.Record({ retryAfterSeconds: IDL.Nat }),
  });
  const Stats = IDL.Record({ total: IDL.Nat, signers: IDL.Nat });
  return IDL.Service({
    attest: IDL.Func([IDL.Vec(IDL.Nat8), IDL.Opt(IDL.Vec(IDL.Nat8))], [IDL.Variant({ ok: Attestation, err: AttestError })], []),
    getAttestation: IDL.Func([IDL.Nat], [IDL.Opt(Attestation)], ['query']),
    findByHash: IDL.Func([IDL.Vec(IDL.Nat8), IDL.Nat, IDL.Nat], [IDL.Vec(Attestation)], ['query']),
    listBySigner: IDL.Func([IDL.Principal, IDL.Nat, IDL.Nat], [IDL.Vec(Attestation)], ['query']),
    stats: IDL.Func([], [Stats], ['query']),
    whoami: IDL.Func([], [IDL.Principal], ['query']),
  });
};
