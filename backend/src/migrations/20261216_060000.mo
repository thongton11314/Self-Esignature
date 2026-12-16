import Map "mo:core/Map";
import Types "../types";

// Adds signing requests (send for signature) and their audit trails.
module {
  type OldActor = {};

  type NewActor = {
    requests : Types.Requests;
  };

  public func migration(_ : OldActor) : NewActor {
    { requests = { map = Map.empty(); var nextId = 0 } }
  };
}
