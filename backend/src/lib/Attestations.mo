import Array "mo:core/Array";
import Blob "mo:core/Blob";
import Int "mo:core/Int";
import List "mo:core/List";
import Map "mo:core/Map";
import Nat "mo:core/Nat";
import Principal "mo:core/Principal";
import Types "../types";

module {
  public let HASH_BYTES = 32;
  /// Most records a single query returns.
  public let MAX_PAGE = 100;
  /// Writes one signer may make per window.
  public let RATE_LIMIT = 30;
  public let RATE_WINDOW_NS : Int = 3_600_000_000_000; // one hour

  public func validHash(h : Blob) : Bool {
    h.size() == HASH_BYTES
  };

  func addByHash(log : Types.Log, hash : Blob, id : Nat) {
    switch log.byHash.get(hash) {
      case ?ids { ids.add(id) };
      case null { log.byHash.add(hash, List.singleton<Nat>(id)) };
    }
  };

  func addBySigner(log : Types.Log, signer : Principal, id : Nat) {
    switch log.bySigner.get(signer) {
      case ?ids { ids.add(id) };
      case null { log.bySigner.add(signer, List.singleton<Nat>(id)) };
    }
  };

  /// The signer's existing record for this exact signed file, if any.
  public func findOwn(log : Types.Log, signer : Principal, documentHash : Blob) : ?Types.Attestation {
    let ids = log.byHash.get(documentHash) ?? (return null);
    for id in ids.values() {
      let r = log.records.at(id);
      if r.signer == signer and r.documentHash == documentHash { return ?r };
    };
    null
  };

  public func append(log : Types.Log, signer : Principal, documentHash : Blob, originalHash : ?Blob, now : Int) : Types.Attestation {
    let id = log.records.size();
    let record : Types.Attestation = { id; signer; documentHash; originalHash; timestamp = now };
    log.records.add(record);
    addByHash(log, documentHash, id);
    switch originalHash {
      case ?o { if o != documentHash { addByHash(log, o, id) } };
      case null {};
    };
    addBySigner(log, signer, id);
    record
  };

  public func get(log : Types.Log, id : Nat) : ?Types.Attestation {
    log.records.get(id)
  };

  func page(log : Types.Log, ids : List.List<Nat>, offset : Nat, limit : Nat) : [Types.Attestation] {
    let n = ids.size();
    if offset >= n { return [] };
    let take = Nat.min(Nat.min(limit, MAX_PAGE), n - offset);
    ids.sliceToArray(offset, offset + take).map(func id = log.records.at(id))
  };

  /// Records whose signed-file or original-file hash equals `hash`, oldest first.
  public func findByHash(log : Types.Log, hash : Blob, offset : Nat, limit : Nat) : [Types.Attestation] {
    switch log.byHash.get(hash) {
      case ?ids { page(log, ids, offset, limit) };
      case null { [] };
    }
  };

  public func listBySigner(log : Types.Log, signer : Principal, offset : Nat, limit : Nat) : [Types.Attestation] {
    switch log.bySigner.get(signer) {
      case ?ids { page(log, ids, offset, limit) };
      case null { [] };
    }
  };

  public func stats(log : Types.Log) : Types.Stats {
    { total = log.records.size(); signers = log.bySigner.size() }
  };

  /// Counts one write against the signer's budget. Returns the seconds to wait when over it.
  public func takeRate(windows : Map.Map<Principal, Types.RateWindow>, signer : Principal, now : Int) : ?Nat {
    switch windows.get(signer) {
      case ?w {
        if now - w.start < RATE_WINDOW_NS {
          if w.count >= RATE_LIMIT {
            let waitNs = RATE_WINDOW_NS - (now - w.start);
            return ?Int.abs(waitNs / 1_000_000_000 + 1);
          };
          windows.add(signer, { w with count = w.count + 1 });
          return null;
        };
      };
      case null {};
    };
    windows.add(signer, { start = now; count = 1 });
    null
  };
}
