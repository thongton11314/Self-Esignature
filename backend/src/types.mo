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

  // ------------------------------------------------------------------
  // Send for signature: requests that other people sign, in their own browser.
  //
  // The canister only ever holds ciphertext. The owner's browser encrypts the
  // document (and the request's title, signer names and field layout, in
  // `meta`) with a key that travels only in the signing link's `#` part, which
  // browsers never send to a server.

  /// What a signing link proves: "I hold the secret for signer slot N".
  public type LinkAuth = { slot : Nat; secret : Blob };

  public type SlotState = {
    #pending;
    #signed : { at : Int; by : Principal; hash : Blob };
    #declined : { at : Int };
  };

  /// One signer's place in a request.
  public type Slot = {
    /// Signers sign in ascending order; equal numbers may sign in any order.
    order : Nat;
    /// SHA-256 of the link secret. The secret itself is never stored.
    var secretHash : Blob;
    /// When set, only this Internet Identity may sign this slot.
    expected : ?Principal;
    /// The first signed-in ID to open the link. A forwarded link then can't be used by anyone else.
    var boundTo : ?Principal;
    var state : SlotState;
    var opened : Bool;
    var lastViewLogged : Int;
    /// Per-link write budget.
    var windowStart : Int;
    var calls : Nat;
    /// A signed version being uploaded, before `signRequest`.
    var staged : ?Staged;
  };

  public type Staged = { baseVersion : Nat; chunks : [var ?Blob]; var bytes : Nat };

  public type RequestStatus = { #draft; #open; #completed; #declined; #revoked };

  public type Request = {
    id : Nat;
    createdAt : Int;
    var expiresAt : Int;
    var status : RequestStatus;
    /// SHA-256 of the document as sent (plaintext, computed in the owner's browser).
    originalHash : Blob;
    /// SHA-256 of the latest signed version.
    var currentHash : Blob;
    var version : Nat;
    /// Encrypted title, signer names and field layout.
    meta : Blob;
    /// The current version, encrypted, in chunks. Emptied when revoked or deleted.
    var chunks : [var ?Blob];
    var size : Nat;
    slots : [Slot];
    events : List.List<Event>;
  };

  public type EventKind = {
    #created;
    #sent;
    #opened;
    #viewed;
    #signed;
    #declined;
    #completed;
    #revoked;
    #linkReplaced;
    #extended;
    #documentDeleted;
  };

  /// One audit-trail entry, time-stamped by the Internet Computer.
  public type Event = {
    at : Int;
    kind : EventKind;
    slot : ?Nat;
    by : ?Principal;
    /// Document fingerprint the event refers to (SHA-256 of the plaintext version).
    hash : ?Blob;
    version : Nat;
  };

  public type Requests = {
    map : Map.Map<Nat, Request>;
    var nextId : Nat;
  };

  public type NewSigner = { order : Nat; secretHash : Blob; expected : ?Principal };

  public type NewRequest = {
    originalHash : Blob;
    size : Nat;
    chunkCount : Nat;
    meta : Blob;
    expiresAt : Int;
    signers : [NewSigner];
  };

  public type SlotView = {
    slot : Nat;
    order : Nat;
    state : { #pending; #signed; #declined };
    at : ?Int;
    by : ?Principal;
    hash : ?Blob;
    boundTo : ?Principal;
    opened : Bool;
  };

  public type RequestView = {
    id : Nat;
    status : { #draft; #open; #completed; #declined; #revoked; #expired };
    createdAt : Int;
    expiresAt : Int;
    originalHash : Blob;
    currentHash : Blob;
    version : Nat;
    size : Nat;
    chunkCount : Nat;
    hasDocument : Bool;
    meta : Blob;
    signers : [SlotView];
    /// The caller's slot when they came with a link.
    you : ?Nat;
    /// True when the caller's slot may sign now (order and state allow it).
    yourTurn : Bool;
  };

  public type RequestSummary = {
    id : Nat;
    status : { #draft; #open; #completed; #declined; #revoked; #expired };
    createdAt : Int;
    expiresAt : Int;
    signed : Nat;
    signers : Nat;
    meta : Blob;
  };

  public type RequestError = {
    #notOwner;
    #notFound;
    #badLink;
    #expired;
    #closed;
    #notYourTurn;
    #alreadySigned;
    #wrongSigner;
    #signInRequired;
    #staleVersion : { current : Nat };
    #incomplete : { missing : Nat };
    #tooLarge : { maxBytes : Nat };
    #rateLimited : { retryAfterSeconds : Nat };
    #invalid : Text;
  };

  /// Instructions used per method since the last upgrade (for keeping calls lean).
  public type CallCost = { method : Text; calls : Nat; totalInstructions : Nat; maxInstructions : Nat };
}
