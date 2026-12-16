import Principal "mo:core/Principal";
import AttestationsMixin "mixins/Attestations";
import Types "types";

// Public, append-only log of e-signatures made with Internet Identity.
// Each record says: principal X signed the file with SHA-256 H at IC time T.
actor {
  let log : Types.Log;

  include AttestationsMixin(log);

  // Cycle saving only; every method repeats its own checks.
  system func inspect({ caller : Principal; arg : Blob; msg : { #attest : () -> (Blob, ?Blob); #findByHash : () -> (Blob, Nat, Nat); #getAttestation : () -> Nat; #listBySigner : () -> (Principal, Nat, Nat); #stats : () -> (); #whoami : () -> () } }) : Bool {
    switch msg {
      case (#attest _) { not caller.isAnonymous() and arg.size() <= 256 };
      case (#findByHash _) { false };
      case (#getAttestation _) { false };
      case (#listBySigner _) { false };
      case (#stats _) { false };
      case (#whoami _) { false };
    }
  };
}
