import Map "mo:core/Map";
import Principal "mo:core/Principal";
import AttestationsMixin "mixins/Attestations";
import DirectoryMixin "mixins/Directory";
import SpaceMixin "mixins/Space";
import Types "types";

// Public, append-only log of e-signatures made with Internet Identity.
// Each record says: principal X signed the file with SHA-256 H at IC time T.
//
// The same code runs two ways:
// - a person's own "space": they create and pay for the canister, `claim` it,
//   and only they can record signatures and keep their signature image in it;
// - the shared log (no owner): anyone signed in may record, rate limited, and
//   it also remembers which space belongs to whom (`registerSpace`).
actor {
  let log : Types.Log;
  let config : Types.Config;
  let profile : Types.Profile;
  let spaces : Map.Map<Principal, Principal>;

  include AttestationsMixin(log, config);
  include SpaceMixin(log, config, profile);
  include DirectoryMixin(spaces);

  // Cycle saving only; every method repeats its own checks.
  system func inspect({ caller : Principal; arg : Blob; msg : { #attest : () -> (Blob, ?Blob); #claim : () -> (); #findByHash : () -> (Blob, Nat, Nat); #getAttestation : () -> Nat; #getImage : () -> Types.ImageKind; #info : () -> (); #listBySigner : () -> (Principal, Nat, Nat); #mySpace : () -> (); #owner : () -> (); #registerSpace : () -> Principal; #setImage : () -> (Types.ImageKind, ?{ data : Blob; mime : Text }); #spaceOf : () -> Principal; #stats : () -> (); #whoami : () -> () } }) : Bool {
    switch msg {
      case (#attest _) { not caller.isAnonymous() and arg.size() <= 256 };
      case (#claim _) { caller.isController() };
      case (#registerSpace _) { not caller.isAnonymous() and arg.size() <= 128 };
      case (#setImage _) { not caller.isAnonymous() and arg.size() <= 600_000 };
      case (#getImage _) { false };
      case (#info _) { false };
      case (#mySpace _) { false };
      case (#owner _) { false };
      case (#spaceOf _) { false };
      case (#findByHash _) { false };
      case (#getAttestation _) { false };
      case (#listBySigner _) { false };
      case (#stats _) { false };
      case (#whoami _) { false };
    }
  };
}
