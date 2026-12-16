import Map "mo:core/Map";
import Principal "mo:core/Principal";
import AttestationsMixin "mixins/Attestations";
import DirectoryMixin "mixins/Directory";
import RequestsMixin "mixins/Requests";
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
  let requests : Types.Requests;

  include AttestationsMixin(log, config);
  include SpaceMixin(log, config, profile);
  include DirectoryMixin(spaces);
  include RequestsMixin(log, config, requests);

  // Cycle saving only; every method repeats its own checks.
  system func inspect({ caller : Principal; arg : Blob; msg : { #attest : () -> (Blob, ?Blob); #auditTrail : () -> (Nat, ?Types.LinkAuth); #callCosts : () -> (); #claim : () -> (); #createRequest : () -> Types.NewRequest; #declineRequest : () -> (Nat, Types.LinkAuth); #deleteDocument : () -> Nat; #extendRequest : () -> (Nat, Int); #findByHash : () -> (Blob, Nat, Nat); #getAttestation : () -> Nat; #getChunk : () -> (Nat, ?Types.LinkAuth, Nat); #getImage : () -> Types.ImageKind; #info : () -> (); #listBySigner : () -> (Principal, Nat, Nat); #listRequests : () -> (Nat, Nat); #mySpace : () -> (); #openRequest : () -> (Nat, ?Types.LinkAuth); #owner : () -> (); #putChunk : () -> (Nat, ?Types.LinkAuth, Nat, Nat, Blob); #recordOpen : () -> (Nat, Types.LinkAuth); #registerSpace : () -> Principal; #replaceLink : () -> (Nat, Nat, Blob); #revokeRequest : () -> Nat; #sendRequest : () -> Nat; #setImage : () -> (Types.ImageKind, ?{ data : Blob; mime : Text }); #signRequest : () -> (Nat, Types.LinkAuth, Nat, Blob); #spaceOf : () -> Principal; #stats : () -> (); #whoami : () -> () } }) : Bool {
    // Signing requests only exist in a person's own space.
    let owned = config.owner != null;
    switch msg {
      case (#attest _) { not caller.isAnonymous() and arg.size() <= 256 };
      case (#claim _) { caller.isController() };
      case (#registerSpace _) { not caller.isAnonymous() and arg.size() <= 128 };
      case (#setImage _) { not caller.isAnonymous() and arg.size() <= 600_000 };
      case (#createRequest _) { owned and config.owner == ?caller and arg.size() <= 80_000 };
      case (#putChunk _) { owned and arg.size() <= 1_049_000 };
      case (#sendRequest _ or #revokeRequest _ or #replaceLink _ or #extendRequest _ or #deleteDocument _) {
        owned and config.owner == ?caller and arg.size() <= 256
      };
      // Opening a link works before signing in; signing and declining check the caller.
      case (#recordOpen _) { owned and arg.size() <= 256 };
      case (#signRequest _ or #declineRequest _) { owned and not caller.isAnonymous() and arg.size() <= 256 };
      case (#getImage _ or #info _ or #mySpace _ or #owner _ or #spaceOf _ or #findByHash _ or #getAttestation _ or #listBySigner _ or #stats _ or #whoami _) { false };
      case (#openRequest _ or #getChunk _ or #auditTrail _ or #listRequests _ or #callCosts _) { false };
    }
  };
}
