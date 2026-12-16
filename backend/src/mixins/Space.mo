import Principal "mo:core/Principal";
import Result "mo:core/Result";
import Time "mo:core/Time";
import Attestations "../lib/Attestations";
import Types "../types";

mixin (log : Types.Log, config : Types.Config, profile : Types.Profile) {
  transient let MAX_IMAGE_BYTES = 512 * 1024;

  /// Makes the calling controller the owner. Run once, right after a person
  /// installs their own space; a canister nobody claims stays a shared log.
  public shared ({ caller }) func claim() : async Result.Result<Principal, Types.ClaimError> {
    switch (config.owner) {
      case (?o) { #err(#alreadyOwned(o)) };
      case null {
        if (caller.isAnonymous() or not caller.isController()) { return #err(#notController) };
        config.owner := ?caller;
        #ok(caller)
      };
    }
  };

  public query func owner() : async ?Principal {
    config.owner
  };

  public query func info() : async Types.Info {
    let s = Attestations.stats(log);
    {
      owner = config.owner;
      total = s.total;
      signers = s.signers;
      hasSignature = profile.signature != null;
    }
  };

  /// Save, replace (?image) or delete (null) the owner's signature or initials.
  public shared ({ caller }) func setImage(kind : Types.ImageKind, image : ?{ data : Blob; mime : Text }) : async Result.Result<(), Types.ProfileError> {
    if (config.owner != ?caller) { return #err(#notOwner) };
    let stored : ?Types.Image = switch (image) {
      case null { null };
      case (?i) {
        if (i.data.size() > MAX_IMAGE_BYTES) { return #err(#tooLarge({ maxBytes = MAX_IMAGE_BYTES })) };
        if (i.mime != "image/png" and i.mime != "image/jpeg" and i.mime != "image/webp") { return #err(#badMime) };
        ?{ data = i.data; mime = i.mime; updatedAt = Time.now() }
      };
    };
    switch (kind) {
      case (#signature) { profile.signature := stored };
      case (#initials) { profile.initials := stored };
    };
    #ok
  };

  /// The owner's saved image. Only the owner can read it.
  public query ({ caller }) func getImage(kind : Types.ImageKind) : async ?Types.Image {
    if (config.owner != ?caller) { return null };
    switch (kind) {
      case (#signature) { profile.signature };
      case (#initials) { profile.initials };
    }
  };
}
