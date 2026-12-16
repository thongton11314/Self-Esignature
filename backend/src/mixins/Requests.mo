import Array "mo:core/Array";
import Iter "mo:core/Iter";
import IC "mo:core/InternetComputer";
import Nat64 "mo:core/Nat64";
import List "mo:core/List";
import Map "mo:core/Map";
import Nat "mo:core/Nat";
import Principal "mo:core/Principal";
import Result "mo:core/Result";
import Text "mo:core/Text";
import Time "mo:core/Time";
import Attestations "../lib/Attestations";
import R "../lib/Requests";
import Types "../types";

/// Send for signature. The owner of a space prepares an encrypted document,
/// names who signs and in which order, and shares one link per signer. Each
/// signer opens their link, signs in their own browser with Internet Identity
/// and uploads the newly signed (still encrypted) version. Every step is kept
/// in the request's audit trail, time-stamped by the Internet Computer, and
/// each signature is also an ordinary signature record (see `attest`).
///
/// Reads (`openRequest`, `getChunk`, `auditTrail`, `listRequests`) are query
/// calls: free, and fast. Only state changes are update calls, and none of
/// them awaits anything, so each one finishes in a single message.
mixin (log : Types.Log, config : Types.Config, requests : Types.Requests) {
  /// Instructions per update method since the last upgrade.
  transient let costs = Map.empty<Text, Types.CallCost>();

  func meter(method : Text) {
    let used = IC.performanceCounter(0).toNat();
    let c = costs.get(method) ?? { method; calls = 0; totalInstructions = 0; maxInstructions = 0 };
    costs.add(method, { c with calls = c.calls + 1; totalInstructions = c.totalInstructions + used; maxInstructions = Nat.max(c.maxInstructions, used) });
  };

  func isOwner(caller : Principal) : Bool = config.owner == ?caller;

  func ownRequest(caller : Principal, id : Nat) : Result.Result<Types.Request, Types.RequestError> {
    if (not isOwner(caller)) return #err(#notOwner);
    switch (requests.map.get(id)) { case (?r) #ok(r); case null #err(#notFound) };
  };

  /// The request and the caller's slot (null for the owner), checked for reading.
  func readable(caller : Principal, id : Nat, link : ?Types.LinkAuth, now : Int) : Result.Result<(Types.Request, ?Nat), Types.RequestError> {
    let r = switch (requests.map.get(id)) { case (?r) r; case null { return #err(#notFound) } };
    switch (link) {
      case null { if (isOwner(caller)) #ok((r, null)) else #err(#notOwner) };
      case (?l) {
        let s = switch (R.slotFor(r, l)) { case (?s) s; case null { return #err(#badLink) } };
        // Once a signer has signed in on their link, nobody else can use it.
        switch (s.boundTo) { case (?p) { if (p != caller) return #err(#wrongSigner) }; case null {} };
        switch (R.effectiveStatus(r, now)) {
          case (#draft or #revoked) { #err(#closed) };
          case (#expired) { #err(#expired) };
          case _ { #ok((r, ?l.slot)) };
        }
      };
    }
  };

  /// A signer's link, checked for writing: open request, valid link, within budget.
  func writable(caller : Principal, id : Nat, link : Types.LinkAuth, now : Int) : Result.Result<(Types.Request, Types.Slot), Types.RequestError> {
    let r = switch (requests.map.get(id)) { case (?r) r; case null { return #err(#notFound) } };
    let s = switch (R.slotFor(r, link)) { case (?s) s; case null { return #err(#badLink) } };
    switch (R.effectiveStatus(r, now)) {
      case (#open) {};
      case (#expired) { return #err(#expired) };
      case _ { return #err(#closed) };
    };
    switch (R.takeLinkCall(s, now)) {
      case (?wait) { return #err(#rateLimited({ retryAfterSeconds = wait })) };
      case null {};
    };
    if (not R.bind(s, caller)) return #err(#wrongSigner);
    #ok((r, s))
  };

  // ------------------------------------------------------------ owner

  /// Start a request (draft). Upload the encrypted document with `putChunk`, then `sendRequest`.
  public shared ({ caller }) func createRequest(req : Types.NewRequest) : async Result.Result<Nat, Types.RequestError> {
    let res = do {
      let now = Time.now();
      if (not isOwner(caller)) { #err(#notOwner) } else if (not Attestations.validHash(req.originalHash)) {
        #err(#invalid("originalHash must be a 32-byte SHA-256 digest"))
      } else if (req.size == 0 or req.size > R.MAX_DOC_BYTES) {
        #err(#tooLarge({ maxBytes = R.MAX_DOC_BYTES }))
      } else if (req.chunkCount != (req.size + R.CHUNK_BYTES - 1 : Nat) / R.CHUNK_BYTES) {
        #err(#invalid("chunkCount does not match size"))
      } else if (req.meta.size() > R.MAX_META_BYTES) {
        #err(#tooLarge({ maxBytes = R.MAX_META_BYTES }))
      } else if (req.signers.size() == 0 or req.signers.size() > R.MAX_SIGNERS) {
        #err(#invalid("a request needs 1 to " # R.MAX_SIGNERS.toText() # " signers"))
      } else if (req.expiresAt <= now or req.expiresAt > now + R.MAX_TTL_NS) {
        #err(#invalid("expiresAt must be in the next year"))
      } else if (req.signers.any(func(s : Types.NewSigner) : Bool = not Attestations.validHash(s.secretHash))) {
        #err(#invalid("secretHash must be a 32-byte SHA-256 digest"))
      } else {
        let id = requests.nextId;
        requests.nextId += 1;
        let r : Types.Request = {
          id;
          createdAt = now;
          var expiresAt = req.expiresAt;
          var status = #draft;
          originalHash = req.originalHash;
          var currentHash = req.originalHash;
          var version = 0;
          meta = req.meta;
          var chunks = R.emptyChunks(req.chunkCount);
          var size = req.size;
          slots = req.signers.map(
            func(s : Types.NewSigner) : Types.Slot = {
              order = s.order;
              var secretHash = s.secretHash;
              expected = s.expected;
              var boundTo = null;
              var state = #pending;
              var opened = false;
              var lastViewLogged = 0;
              var windowStart = 0;
              var calls = 0;
              var staged = null;
            }
          );
          events = List.empty();
        };
        R.log(r, now, #created, null, ?caller, ?req.originalHash);
        requests.map.add(id, r);
        #ok(id)
      }
    };
    meter("createRequest");
    res
  };

  /// Upload one chunk of ciphertext. The owner fills a draft (link = null);
  /// a signer uploads their signed version (with their link) before `signRequest`.
  /// Index 0 starts a new upload.
  public shared ({ caller }) func putChunk(id : Nat, link : ?Types.LinkAuth, index : Nat, total : Nat, data : Blob) : async Result.Result<(), Types.RequestError> {
    let res : Result.Result<(), Types.RequestError> = do {
      let now = Time.now();
      if (data.size() == 0 or data.size() > R.CHUNK_BYTES) {
        #err(#tooLarge({ maxBytes = R.CHUNK_BYTES }))
      } else switch (link) {
        case null {
          switch (ownRequest(caller, id)) {
            case (#err e) #err(e);
            case (#ok r) {
              if (r.status != #draft) { #err(#closed) } else if (index >= r.chunks.size() or total != r.chunks.size()) {
                #err(#invalid("chunk index out of range"))
              } else { r.chunks[index] := ?data; #ok }
            };
          }
        };
        case (?l) {
          switch (writable(caller, id, l, now)) {
            case (#err e) #err(e);
            case (#ok((r, s))) {
              let maxBytes = Nat.min(R.MAX_DOC_BYTES, Nat.max(2 * r.size, r.size + 4 * R.CHUNK_BYTES));
              if (caller.isAnonymous()) { #err(#signInRequired) } else if (not R.turnOf(r, l.slot)) {
                #err(if (R.isSigned(s)) #alreadySigned else #notYourTurn)
              } else if (total == 0 or total * R.CHUNK_BYTES > maxBytes + R.CHUNK_BYTES or index >= total) {
                #err(#tooLarge({ maxBytes }))
              } else {
                if (index == 0) {
                  s.staged := ?{ baseVersion = r.version; chunks = R.emptyChunks(total); var bytes = 0 };
                };
                switch (s.staged) {
                  case null { #err(#invalid("start the upload with chunk 0")) };
                  case (?st) {
                    if (st.chunks.size() != total) { #err(#invalid("total changed during the upload")) } else {
                      let before = switch (st.chunks[index]) { case (?b) b.size(); case null 0 };
                      if ((st.bytes - before : Nat) + data.size() > maxBytes) { #err(#tooLarge({ maxBytes })) } else {
                        st.chunks[index] := ?data;
                        st.bytes := (st.bytes - before : Nat) + data.size();
                        #ok
                      }
                    }
                  };
                }
              }
            };
          }
        };
      }
    };
    meter("putChunk");
    res
  };

  /// Opens a draft whose document is fully uploaded. Links work from now on.
  public shared ({ caller }) func sendRequest(id : Nat) : async Result.Result<Types.RequestView, Types.RequestError> {
    let res = switch (ownRequest(caller, id)) {
      case (#err e) #err(e);
      case (#ok r) {
        let now = Time.now();
        let missing = R.missing(r.chunks);
        if (r.status != #draft) { #err(#closed) } else if (missing > 0) { #err(#incomplete({ missing })) } else {
          r.status := #open;
          R.log(r, now, #sent, null, ?caller, ?r.originalHash);
          #ok(R.view(r, null, now))
        }
      };
    };
    meter("sendRequest");
    res
  };

  /// Stops a request: links stop working and the encrypted document is deleted.
  /// The audit trail stays.
  public shared ({ caller }) func revokeRequest(id : Nat) : async Result.Result<(), Types.RequestError> {
    let res = switch (ownRequest(caller, id)) {
      case (#err e) #err(e);
      case (#ok r) {
        if (r.status != #open and r.status != #draft) { #err(#closed) } else {
          r.status := #revoked;
          r.chunks := R.emptyChunks(0);
          for (s in r.slots.values()) { s.staged := null };
          R.log(r, Time.now(), #revoked, null, ?caller, null);
          #ok
        }
      };
    };
    meter("revokeRequest");
    res
  };

  /// Replaces one signer's link, e.g. if it was sent to the wrong person.
  /// The old link stops working at once.
  public shared ({ caller }) func replaceLink(id : Nat, slot : Nat, secretHash : Blob) : async Result.Result<(), Types.RequestError> {
    let res = switch (ownRequest(caller, id)) {
      case (#err e) #err(e);
      case (#ok r) {
        if (r.status != #open and r.status != #draft) { #err(#closed) } else if (slot >= r.slots.size()) { #err(#notFound) } else if (not Attestations.validHash(secretHash)) {
          #err(#invalid("secretHash must be a 32-byte SHA-256 digest"))
        } else if (R.isSigned(r.slots[slot])) { #err(#alreadySigned) } else {
          let s = r.slots[slot];
          s.secretHash := secretHash;
          s.boundTo := null;
          s.staged := null;
          s.state := #pending;
          R.log(r, Time.now(), #linkReplaced, ?slot, ?caller, null);
          #ok
        }
      };
    };
    meter("replaceLink");
    res
  };

  public shared ({ caller }) func extendRequest(id : Nat, expiresAt : Int) : async Result.Result<(), Types.RequestError> {
    let res = switch (ownRequest(caller, id)) {
      case (#err e) #err(e);
      case (#ok r) {
        let now = Time.now();
        if (r.status != #open) { #err(#closed) } else if (expiresAt <= now or expiresAt > now + R.MAX_TTL_NS) {
          #err(#invalid("expiresAt must be in the next year"))
        } else {
          r.expiresAt := expiresAt;
          R.log(r, now, #extended, null, ?caller, null);
          #ok
        }
      };
    };
    meter("extendRequest");
    res
  };

  /// Deletes the encrypted document of a finished request to free space.
  /// The audit trail and signature records stay.
  public shared ({ caller }) func deleteDocument(id : Nat) : async Result.Result<(), Types.RequestError> {
    let res = switch (ownRequest(caller, id)) {
      case (#err e) #err(e);
      case (#ok r) {
        let now = Time.now();
        if (R.effectiveStatus(r, now) == #open) { #err(#invalid("revoke the request first")) } else {
          if (r.status == #draft) { r.status := #revoked };
          r.chunks := R.emptyChunks(0);
          for (s in r.slots.values()) { s.staged := null };
          R.log(r, now, #documentDeleted, null, ?caller, null);
          #ok
        }
      };
    };
    meter("deleteDocument");
    res
  };

  /// The owner's requests, newest first.
  public query ({ caller }) func listRequests(offset : Nat, limit : Nat) : async [Types.RequestSummary] {
    if (not isOwner(caller)) return [];
    let n = requests.nextId;
    if (offset >= n) return [];
    let take = Nat.min(Nat.min(limit, 100), n - offset);
    let now = Time.now();
    let out = List.empty<Types.RequestSummary>();
    var i = 0;
    while (i < take) {
      switch (requests.map.get((n - 1 - offset - i : Nat))) { case (?r) out.add(R.summary(r, now)); case null {} };
      i += 1;
    };
    out.toArray()
  };

  // ------------------------------------------------- owner and signers

  /// The request as the owner (link = null) or a signer sees it. Free (query).
  public query ({ caller }) func openRequest(id : Nat, link : ?Types.LinkAuth) : async Result.Result<Types.RequestView, Types.RequestError> {
    let now = Time.now();
    switch (readable(caller, id, link, now)) {
      case (#err e) #err(e);
      case (#ok((r, you))) #ok(R.view(r, you, now));
    }
  };

  /// One chunk of the current encrypted version. Free (query).
  public query ({ caller }) func getChunk(id : Nat, link : ?Types.LinkAuth, index : Nat) : async Result.Result<Blob, Types.RequestError> {
    switch (readable(caller, id, link, Time.now())) {
      case (#err e) #err(e);
      case (#ok((r, _))) {
        if (index >= r.chunks.size()) return #err(#notFound);
        switch (r.chunks[index]) { case (?c) #ok(c); case null #err(#incomplete({ missing = R.missing(r.chunks) })) };
      };
    }
  };

  /// Every event of the request, oldest first. Free (query).
  public query ({ caller }) func auditTrail(id : Nat, link : ?Types.LinkAuth) : async Result.Result<[Types.Event], Types.RequestError> {
    let r = switch (requests.map.get(id)) { case (?r) r; case null { return #err(#notFound) } };
    // Signers keep access to the trail after the request closes.
    switch (link) {
      case null { if (not isOwner(caller)) return #err(#notOwner) };
      case (?l) {
        let s = switch (R.slotFor(r, l)) { case (?s) s; case null { return #err(#badLink) } };
        switch (s.boundTo) { case (?p) { if (p != caller) return #err(#wrongSigner) }; case null {} };
      };
    };
    #ok(R.events(r))
  };

  // ----------------------------------------------------------- signers

  /// Logs that a signer opened their link. The first signed-in ID to open it
  /// is bound to it. Repeat views are logged at most every 10 minutes.
  public shared ({ caller }) func recordOpen(id : Nat, link : Types.LinkAuth) : async Result.Result<Types.RequestView, Types.RequestError> {
    let now = Time.now();
    let res = switch (writable(caller, id, link, now)) {
      case (#err e) #err(e);
      case (#ok((r, s))) {
        let by = if (caller.isAnonymous()) null else ?caller;
        if (not s.opened) {
          s.opened := true;
          s.lastViewLogged := now;
          R.log(r, now, #opened, ?link.slot, by, ?r.currentHash);
        } else if (now - s.lastViewLogged >= R.VIEW_GAP_NS) {
          s.lastViewLogged := now;
          R.log(r, now, #viewed, ?link.slot, by, ?r.currentHash);
        };
        #ok(R.view(r, ?link.slot, now))
      };
    };
    meter("recordOpen");
    res
  };

  /// Signs: the uploaded version becomes the current document, and the
  /// caller's signature is recorded with the fingerprint of what they signed.
  public shared ({ caller }) func signRequest(id : Nat, link : Types.LinkAuth, baseVersion : Nat, signedHash : Blob) : async Result.Result<Types.Attestation, Types.RequestError> {
    let now = Time.now();
    let res : Result.Result<Types.Attestation, Types.RequestError> = if (caller.isAnonymous()) { #err(#signInRequired) } else if (not Attestations.validHash(signedHash)) {
      #err(#invalid("signedHash must be a 32-byte SHA-256 digest"))
    } else switch (writable(caller, id, link, now)) {
      case (#err e) #err(e);
      case (#ok((r, s))) {
        if (R.isSigned(s)) { #err(#alreadySigned) } else if (not R.turnOf(r, link.slot)) { #err(#notYourTurn) } else if (baseVersion != r.version) {
          #err(#staleVersion({ current = r.version }))
        } else switch (s.staged) {
          case null { #err(#incomplete({ missing = 1 })) };
          case (?st) {
            let missing = R.missing(st.chunks);
            if (st.baseVersion != r.version) { #err(#staleVersion({ current = r.version })) } else if (missing > 0) { #err(#incomplete({ missing })) } else {
              let before = r.currentHash;
              r.chunks := st.chunks;
              r.size := st.bytes;
              r.version += 1;
              r.currentHash := signedHash;
              s.staged := null;
              s.state := #signed({ at = now; by = caller; hash = signedHash });
              R.log(r, now, #signed, ?link.slot, ?caller, ?signedHash);
              // Others who uploaded against the old version must redo it.
              for (o in r.slots.values()) { o.staged := null };
              if (R.allSigned(r)) {
                r.status := #completed;
                R.log(r, now, #completed, null, null, ?signedHash);
              };
              #ok(Attestations.append(log, caller, signedHash, ?before, now))
            }
          };
        }
      };
    };
    meter("signRequest");
    res
  };

  /// The signer refuses to sign. The request stops; the owner can send a new one.
  public shared ({ caller }) func declineRequest(id : Nat, link : Types.LinkAuth) : async Result.Result<(), Types.RequestError> {
    let now = Time.now();
    let res : Result.Result<(), Types.RequestError> = if (caller.isAnonymous()) { #err(#signInRequired) } else switch (writable(caller, id, link, now)) {
      case (#err e) #err(e);
      case (#ok((r, s))) {
        if (R.isSigned(s)) { #err(#alreadySigned) } else {
          s.state := #declined({ at = now });
          r.status := #declined;
          for (o in r.slots.values()) { o.staged := null };
          R.log(r, now, #declined, ?link.slot, ?caller, null);
          #ok
        }
      };
    };
    meter("declineRequest");
    res
  };

  /// Instructions used per update method since the last upgrade.
  public query func callCosts() : async [Types.CallCost] {
    costs.values().toArray()
  };
}
