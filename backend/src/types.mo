import List "mo:core/List";
import Map "mo:core/Map";

module {
  /// One on-chain record: "this Internet Identity signed this file at this time".
  public type Attestation = {
    id : Nat;
    /// The signer's principal, taken from the authenticated call (msg.caller).
    signer : Principal;
    /// SHA-256 of the signed file (32 bytes).
    documentHash : Blob;
    /// SHA-256 of the original, unsigned file, when the signer shared it.
    originalHash : ?Blob;
    /// Internet Computer time when the record was written, in nanoseconds since 1970.
    timestamp : Int;
  };

  public type AttestError = {
    #anonymousCaller;
    #notOwner;
    #invalidHash : Text;
    #rateLimited : { retryAfterSeconds : Nat };
  };

  /// Who may write. A canister with an owner is one person's own "space";
  /// without one it is a shared log anyone signed in may write to.
  public type Config = {
    var owner : ?Principal;
  };

  public type ImageKind = { #signature; #initials };

  /// The owner's saved signature or initials, e.g. a PNG.
  public type Image = {
    data : Blob;
    mime : Text;
    updatedAt : Int;
  };

  /// The only personal data a space keeps: the owner's own signature images.
  public type Profile = {
    var signature : ?Image;
    var initials : ?Image;
  };

  public type ProfileError = {
    #notOwner;
    #tooLarge : { maxBytes : Nat };
    #badMime;
  };

  public type Info = {
    owner : ?Principal;
    total : Nat;
    signers : Nat;
    hasSignature : Bool;
  };

  public type ClaimError = { #alreadyOwned : Principal; #notController };

  public type RegisterError = { #anonymousCaller; #notYourSpace; #unreachable : Text };

  public type Stats = {
    total : Nat;
    signers : Nat;
  };

  /// All stable state of the signature log.
  public type Log = {
    records : List.List<Attestation>;
    /// documentHash and originalHash -> ids of records naming that hash.
    byHash : Map.Map<Blob, List.List<Nat>>;
    /// signer -> ids of that signer's records, oldest first.
    bySigner : Map.Map<Principal, List.List<Nat>>;
  };

  /// Per-signer write budget for the current window (not persisted across upgrades).
  public type RateWindow = {
    start : Int;
    count : Nat;
  };
}
