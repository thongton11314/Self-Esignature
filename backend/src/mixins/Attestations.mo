import Map "mo:core/Map";
import Principal "mo:core/Principal";
import Result "mo:core/Result";
import Time "mo:core/Time";
import Attestations "../lib/Attestations";
import Types "../types";

mixin (log : Types.Log, config : Types.Config) {
  /// Write budgets per signer. Losing them on upgrade only resets the budgets.
  transient let rateWindows = Map.empty<Principal, Types.RateWindow>();

  /// Record that the caller signed the file with SHA-256 `documentHash`.
  /// Signing the same file again returns the existing record.
  public shared ({ caller }) func attest(documentHash : Blob, originalHash : ?Blob) : async Result.Result<Types.Attestation, Types.AttestError> {
    if caller.isAnonymous() { return #err(#anonymousCaller) };
    switch (config.owner) {
      case (?o) { if (o != caller) { return #err(#notOwner) } };
      case null {};
    };
    if not Attestations.validHash(documentHash) {
      return #err(#invalidHash("documentHash must be a 32-byte SHA-256 digest"));
    };
    switch originalHash {
      case ?o {
        if not Attestations.validHash(o) {
          return #err(#invalidHash("originalHash must be a 32-byte SHA-256 digest"));
        };
      };
      case null {};
    };
    switch Attestations.findOwn(log, caller, documentHash) {
      case ?existing { return #ok(existing) };
      case null {};
    };
    let now = Time.now();
    // A shared log limits each ID; an owner pays for their own space and is not limited.
    if (config.owner == null) {
      switch (Attestations.takeRate(rateWindows, caller, now)) {
        case (?wait) { return #err(#rateLimited({ retryAfterSeconds = wait })) };
        case null {};
      };
    };
    #ok(Attestations.append(log, caller, documentHash, originalHash, now))
  };

  public query func getAttestation(id : Nat) : async ?Types.Attestation {
    Attestations.get(log, id)
  };

  /// Every record naming this SHA-256 as the signed file or as the original, oldest first.
  public query func findByHash(hash : Blob, offset : Nat, limit : Nat) : async [Types.Attestation] {
    Attestations.findByHash(log, hash, offset, limit)
  };

  public query func listBySigner(signer : Principal, offset : Nat, limit : Nat) : async [Types.Attestation] {
    Attestations.listBySigner(log, signer, offset, limit)
  };

  public query func stats() : async Types.Stats {
    Attestations.stats(log)
  };

  public query ({ caller }) func whoami() : async Principal {
    caller
  };
}
