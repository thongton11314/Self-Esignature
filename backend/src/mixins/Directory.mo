import Map "mo:core/Map";
import Principal "mo:core/Principal";
import Result "mo:core/Result";
import Types "../types";

mixin (spaces : Map.Map<Principal, Principal>) {
  /// Remembers the caller's own space so they find it again on any device.
  /// The space must name the caller as its owner.
  public shared ({ caller }) func registerSpace(space : Principal) : async Result.Result<(), Types.RegisterError> {
    if (caller.isAnonymous()) { return #err(#anonymousCaller) };
    let target = actor (space.toText()) : actor { owner : shared query () -> async ?Principal };
    let owner = try { await target.owner() } catch _ { return #err(#unreachable("the space did not answer")) };
    if (owner != ?caller) { return #err(#notYourSpace) };
    spaces.add(caller, space);
    #ok
  };

  public query ({ caller }) func mySpace() : async ?Principal {
    spaces.get(caller)
  };

  public query func spaceOf(user : Principal) : async ?Principal {
    spaces.get(user)
  };
}
