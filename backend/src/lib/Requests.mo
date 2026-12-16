import Array "mo:core/Array";
import Int "mo:core/Int";
import List "mo:core/List";
import Principal "mo:core/Principal";
import VarArray "mo:core/VarArray";
import Sha256 "Sha256";
import Types "../types";

/// Helpers for signing requests. No awaits anywhere: every call finishes in
/// one message, which keeps them cheap and atomic.
module {
  /// Largest chunk of ciphertext per call (the ingress limit is 2 MiB).
  public let CHUNK_BYTES = 1_048_576;
  /// Largest document a request can carry.
  public let MAX_DOC_BYTES = 33_554_432; // 32 MiB
  public let MAX_META_BYTES = 65_536;
  public let MAX_SIGNERS = 20;
  public let MAX_TTL_NS : Int = 31_622_400_000_000_000; // 366 days
  /// Writes one signing link may make per window (opening, uploading, signing).
  public let LINK_CALLS = 120;
  public let LINK_WINDOW_NS : Int = 3_600_000_000_000;
  /// A repeat view is logged at most this often per link.
  public let VIEW_GAP_NS : Int = 600_000_000_000;

  public func effectiveStatus(r : Types.Request, now : Int) : { #draft; #open; #completed; #declined; #revoked; #expired } {
    switch (r.status) {
      case (#open) { if (now > r.expiresAt) #expired else #open };
      case (#draft) #draft;
      case (#completed) #completed;
      case (#declined) #declined;
      case (#revoked) #revoked;
    }
  };

  /// The slot this link opens, if the secret matches.
  public func slotFor(r : Types.Request, link : Types.LinkAuth) : ?Types.Slot {
    if (link.slot >= r.slots.size()) return null;
    if (link.secret.size() < 16 or link.secret.size() > 64) return null;
    let s = r.slots[link.slot];
    if (Sha256.hash(link.secret) != s.secretHash) return null;
    ?s
  };

  /// Counts one write against the link's budget. Returns the seconds to wait when over it.
  public func takeLinkCall(s : Types.Slot, now : Int) : ?Nat {
    if (now - s.windowStart >= LINK_WINDOW_NS) {
      s.windowStart := now;
      s.calls := 0;
    };
    if (s.calls >= LINK_CALLS) {
      return ?Int.abs((LINK_WINDOW_NS - (now - s.windowStart)) / 1_000_000_000 + 1);
    };
    s.calls += 1;
    null
  };

  public func isSigned(s : Types.Slot) : Bool {
    switch (s.state) { case (#signed _) true; case _ false };
  };

  /// True when every signer with a lower order number has signed.
  public func turnOf(r : Types.Request, slot : Nat) : Bool {
    let me = r.slots[slot];
    switch (me.state) { case (#pending) {}; case _ { return false } };
    for (s in r.slots.values()) {
      if (s.order < me.order and not isSigned(s)) return false;
    };
    true
  };

  public func allSigned(r : Types.Request) : Bool {
    for (s in r.slots.values()) { if (not isSigned(s)) return false };
    true
  };

  public func log(r : Types.Request, now : Int, kind : Types.EventKind, slot : ?Nat, by : ?Principal, hash : ?Blob) {
    r.events.add({ at = now; kind; slot; by; hash; version = r.version });
  };

  /// Binds the slot to the caller on first use, or checks it is the same person.
  public func bind(s : Types.Slot, caller : Principal) : Bool {
    if (caller.isAnonymous()) return true;
    switch (s.expected) { case (?p) { if (p != caller) return false }; case null {} };
    switch (s.boundTo) {
      case (?p) { p == caller };
      case null { s.boundTo := ?caller; true };
    }
  };

  public func missing(chunks : [var ?Blob]) : Nat {
    var n = 0;
    for (c in chunks.values()) { if (c == null) n += 1 };
    n
  };

  public func emptyChunks(n : Nat) : [var ?Blob] = VarArray.repeat(null, n);

  public func slotView(i : Nat, s : Types.Slot) : Types.SlotView {
    let (state, at, by, hash) = switch (s.state) {
      case (#pending) { (#pending, null, null, null) };
      case (#signed x) { (#signed, ?x.at, ?x.by, ?x.hash) };
      case (#declined x) { (#declined, ?x.at, null, null) };
    };
    { slot = i; order = s.order; state; at; by; hash; boundTo = s.boundTo; opened = s.opened }
  };

  public func view(r : Types.Request, you : ?Nat, now : Int) : Types.RequestView {
    let status = effectiveStatus(r, now);
    {
      id = r.id;
      status;
      createdAt = r.createdAt;
      expiresAt = r.expiresAt;
      originalHash = r.originalHash;
      currentHash = r.currentHash;
      version = r.version;
      size = r.size;
      chunkCount = r.chunks.size();
      hasDocument = r.chunks.size() > 0;
      meta = r.meta;
      signers = Array.tabulate<Types.SlotView>(r.slots.size(), func i = slotView(i, r.slots[i]));
      you;
      yourTurn = switch (you) { case (?i) { status == #open and turnOf(r, i) }; case null false };
    }
  };

  public func summary(r : Types.Request, now : Int) : Types.RequestSummary {
    var signed = 0;
    for (s in r.slots.values()) { if (isSigned(s)) signed += 1 };
    {
      id = r.id;
      status = effectiveStatus(r, now);
      createdAt = r.createdAt;
      expiresAt = r.expiresAt;
      signed;
      signers = r.slots.size();
      meta = r.meta;
    }
  };

  public func events(r : Types.Request) : [Types.Event] = r.events.toArray();
}
