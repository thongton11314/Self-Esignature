import List "mo:core/List";
import Map "mo:core/Map";

module {
  type Attestation = {
    id : Nat;
    signer : Principal;
    documentHash : Blob;
    originalHash : ?Blob;
    timestamp : Int;
  };

  type Image = { data : Blob; mime : Text; updatedAt : Int };

  type OldActor = {};

  type NewActor = {
    log : {
      records : List.List<Attestation>;
      byHash : Map.Map<Blob, List.List<Nat>>;
      bySigner : Map.Map<Principal, List.List<Nat>>;
    };
    config : { var owner : ?Principal };
    profile : { var signature : ?Image; var initials : ?Image };
    spaces : Map.Map<Principal, Principal>;
  };

  public func migration(_ : OldActor) : NewActor {
    {
      log = {
        records = List.empty();
        byHash = Map.empty();
        bySigner = Map.empty();
      };
      config = { var owner = null };
      profile = { var signature = null; var initials = null };
      spaces = Map.empty();
    }
  };
}
