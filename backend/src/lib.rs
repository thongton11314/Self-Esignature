//! The `signatures` canister. One code base, two roles:
//!
//! - **A person's own space**: they create and pay for the canister and
//!   `claim` it. Only they record signatures, keep their signature image, and
//!   send documents for signature. No limits: they pay their own way.
//! - **The free community canister** (no owner): anyone signed in may record
//!   signatures and send documents for signature, within daily fair-use limits.
//!   Anyone can top it up, and its balance is public. It also remembers which
//!   space belongs to whom.
//!
//! Reads are query calls (free). Updates never await, except `registerSpace`.
mod mail;
mod requests;
mod store;
mod types;

use candid::{Nat, Principal};
#[allow(unused_imports)] // named by export_candid!
use serde_bytes::ByteBuf;
use ic_cdk::api::{accept_message, is_controller, msg_arg_data, msg_caller, msg_method_name, time};
use ic_cdk::{inspect_message, query, update};
use std::cell::RefCell;
use std::collections::HashMap;
use store::*;
use types::*;

pub const HASH_BYTES: usize = 32;
const MAX_PAGE: u64 = 100;
const MAX_IMAGE_BYTES: usize = 512 * 1024;
pub const DAY_NS: u64 = 86_400_000_000_000;

/// Free community canister: what one ID may do per day.
pub const FREE_SIGNATURES_PER_DAY: u32 = 30;
pub const FREE_REQUESTS_PER_DAY: u32 = 5;

/// Free community canister: what everyone together may do per day. Per-ID limits alone
/// don't hold, because anyone can make new IDs for free.
pub const GLOBAL_SIGNATURES_PER_DAY: u32 = 20_000;
pub const GLOBAL_REQUESTS_PER_DAY: u32 = 1_000;
pub const GLOBAL_INVITES_PER_DAY: u32 = 500;
pub const GLOBAL_UPLOAD_BYTES_PER_DAY: u64 = 1 << 30; // 1 GiB
/// Encrypted documents the community canister keeps at most, all requests together.
pub const COMMUNITY_STORAGE_BYTES: u64 = 10 << 30; // 10 GiB
/// Per-ID maps are trimmed to today's entries once they grow past this.
const PRUNE_AT: usize = 10_000;

/// A kind of free use, counted for everyone together.
#[derive(Clone, Copy)]
pub enum Use {
    Signature,
    Request,
    Invite,
    Bytes(u64),
}

#[derive(Default)]
struct Global {
    day: u64,
    signatures: u32,
    requests: u32,
    invites: u32,
    bytes: u64,
}

thread_local! {
    /// Fair-use counters (day number, signatures, requests). Kept on the heap:
    /// an upgrade only resets the day's counts.
    static FAIR_USE: RefCell<HashMap<Principal, (u64, u32, u32)>> = RefCell::new(HashMap::new());
    /// Everyone's free use today (community canister).
    static GLOBAL: RefCell<Global> = RefCell::new(Global::default());
    /// Instructions per update method: (calls, total, max).
    static COSTS: RefCell<HashMap<&'static str, (u64, u64, u64)>> = RefCell::new(HashMap::new());
}

pub fn now() -> u64 {
    time()
}
pub fn owner() -> Option<Principal> {
    config().owner
}
pub fn is_community() -> bool {
    owner().is_none()
}
pub fn valid_hash(h: &[u8]) -> bool {
    h.len() == HASH_BYTES
}
pub fn nat(n: u64) -> Nat {
    Nat::from(n)
}
pub fn int(n: u64) -> candid::Int {
    candid::Int::from(n)
}

/// Records the instructions this call used so far, for `callCosts`.
pub fn meter(method: &'static str) {
    let used = ic_cdk::api::performance_counter(0);
    COSTS.with(|c| {
        let mut c = c.borrow_mut();
        let e = c.entry(method).or_insert((0, 0, 0));
        e.0 += 1;
        e.1 += used;
        e.2 = e.2.max(used);
    });
}

/// Seconds until the next day starts (IC time, UTC).
pub fn until_tomorrow() -> u64 {
    let t = now();
    ((t / DAY_NS + 1) * DAY_NS - t) / 1_000_000_000 + 1
}

/// Counts one use against everyone's daily allowance. False when it is used up.
/// Only the community canister counts; an own space has no limits.
pub fn take_global(u: Use) -> bool {
    if !is_community() {
        return true;
    }
    let day = now() / DAY_NS;
    GLOBAL.with(|g| {
        let mut g = g.borrow_mut();
        if g.day != day {
            *g = Global { day, ..Global::default() };
        }
        let ok = match u {
            Use::Signature => g.signatures < GLOBAL_SIGNATURES_PER_DAY,
            Use::Request => g.requests < GLOBAL_REQUESTS_PER_DAY,
            Use::Invite => g.invites < GLOBAL_INVITES_PER_DAY,
            Use::Bytes(n) => g.bytes + n <= GLOBAL_UPLOAD_BYTES_PER_DAY,
        };
        if ok {
            match u {
                Use::Signature => g.signatures += 1,
                Use::Request => g.requests += 1,
                Use::Invite => g.invites += 1,
                Use::Bytes(n) => g.bytes += n,
            }
        }
        ok
    })
}

/// Trims a per-ID map to entries that still matter, once it gets large.
pub fn prune<K: std::hash::Hash + Eq, V>(m: &mut HashMap<K, V>, keep: impl FnMut(&K, &mut V) -> bool) {
    if m.len() > PRUNE_AT {
        m.retain(keep);
    }
}

/// Counts one free use; returns the seconds until tomorrow when over the limit
/// (the caller's own, or everyone's together).
pub fn take_free(who: Principal, signature: bool) -> Option<u64> {
    let day = now() / DAY_NS;
    let over = FAIR_USE.with(|f| {
        let mut f = f.borrow_mut();
        prune(&mut f, |_, e| e.0 == day);
        let e = f.entry(who).or_insert((day, 0, 0));
        if e.0 != day {
            *e = (day, 0, 0);
        }
        if signature { e.1 >= FREE_SIGNATURES_PER_DAY } else { e.2 >= FREE_REQUESTS_PER_DAY }
    });
    if over || !take_global(if signature { Use::Signature } else { Use::Request }) {
        return Some(until_tomorrow());
    }
    FAIR_USE.with(|f| {
        if let Some(e) = f.borrow_mut().get_mut(&who) {
            if signature {
                e.1 += 1;
            } else {
                e.2 += 1;
            }
        }
    });
    None
}

// ================================================================ signatures

fn to_attestation(id: u64, r: AttRec) -> Attestation {
    Attestation {
        id: nat(id),
        signer: r.signer,
        document_hash: r.document_hash,
        original_hash: r.original_hash,
        timestamp: int(r.timestamp),
    }
}

fn hash_key(h: &[u8], id: u64) -> [u8; 40] {
    join(&[h, &id.to_be_bytes()])
}
fn signer_key(p: &Principal, id: u64) -> [u8; 38] {
    join(&[&pkey(p), &id.to_be_bytes()])
}

fn ids_by_hash(h: &[u8]) -> Vec<u64> {
    BY_HASH.with(|m| m.borrow().range(hash_key(h, 0)..=hash_key(h, u64::MAX)).map(|e| u64::from_be_bytes(e.key()[32..].try_into().unwrap())).collect())
}
fn ids_by_signer(p: &Principal) -> Vec<u64> {
    BY_SIGNER.with(|m| m.borrow().range(signer_key(p, 0)..=signer_key(p, u64::MAX)).map(|e| u64::from_be_bytes(e.key()[30..].try_into().unwrap())).collect())
}

/// Appends a signature record. Also used when a request is signed.
pub fn append_attestation(signer: Principal, document_hash: Vec<u8>, original_hash: Option<Vec<u8>>, at: u64) -> Attestation {
    let cfg = config();
    let id = cfg.total_attestations;
    let new_signer = ids_by_signer(&signer).is_empty();
    let rec = AttRec { signer, document_hash: document_hash.clone(), original_hash: original_hash.clone(), timestamp: at };
    ATTESTATIONS.with(|m| m.borrow_mut().insert(id, rec.clone()));
    BY_HASH.with(|m| {
        let mut m = m.borrow_mut();
        m.insert(hash_key(&document_hash, id), ());
        if let Some(o) = &original_hash {
            if *o != document_hash {
                m.insert(hash_key(o, id), ());
            }
        }
    });
    BY_SIGNER.with(|m| m.borrow_mut().insert(signer_key(&signer, id), ()));
    set_config(|c| {
        c.total_attestations += 1;
        if new_signer {
            c.distinct_signers += 1;
        }
    });
    to_attestation(id, rec)
}

fn page(ids: Vec<u64>, offset: Nat, limit: Nat) -> Vec<Attestation> {
    let offset = u64::try_from(offset.0).unwrap_or(u64::MAX) as usize;
    let limit = u64::try_from(limit.0).unwrap_or(MAX_PAGE).min(MAX_PAGE) as usize;
    ATTESTATIONS.with(|m| {
        let m = m.borrow();
        ids.into_iter().skip(offset).take(limit).filter_map(|id| m.get(&id).map(|r| to_attestation(id, r))).collect()
    })
}

/// Record that the caller signed the file with SHA-256 `documentHash`.
/// Signing the same file again returns the existing record.
#[update]
fn attest(document_hash: Vec<u8>, original_hash: Option<Vec<u8>>) -> Res<Attestation, AttestError> {
    let res = (|| {
        let caller = msg_caller();
        if caller == Principal::anonymous() {
            return Err(AttestError::AnonymousCaller);
        }
        if let Some(o) = owner() {
            if o != caller {
                return Err(AttestError::NotOwner);
            }
        }
        if !valid_hash(&document_hash) {
            return Err(AttestError::InvalidHash("documentHash must be a 32-byte SHA-256 digest".into()));
        }
        if matches!(&original_hash, Some(o) if !valid_hash(o)) {
            return Err(AttestError::InvalidHash("originalHash must be a 32-byte SHA-256 digest".into()));
        }
        let existing = ATTESTATIONS.with(|m| {
            let m = m.borrow();
            ids_by_hash(&document_hash).into_iter().find_map(|id| m.get(&id).filter(|r| r.signer == caller && r.document_hash == document_hash).map(|r| to_attestation(id, r)))
        });
        if let Some(e) = existing {
            return Ok(e);
        }
        // The community canister is free within a daily limit per ID.
        if is_community() {
            if let Some(wait) = take_free(caller, true) {
                return Err(AttestError::RateLimited { retry_after_seconds: nat(wait) });
            }
        }
        Ok(append_attestation(caller, document_hash, original_hash, now()))
    })();
    meter("attest");
    res.into()
}

#[query(name = "getAttestation")]
fn get_attestation(id: Nat) -> Option<Attestation> {
    let id = u64::try_from(id.0).ok()?;
    ATTESTATIONS.with(|m| m.borrow().get(&id)).map(|r| to_attestation(id, r))
}

/// Every record naming this SHA-256 as the signed file or as the original, oldest first.
#[query(name = "findByHash")]
fn find_by_hash(hash: Vec<u8>, offset: Nat, limit: Nat) -> Vec<Attestation> {
    if !valid_hash(&hash) {
        return vec![];
    }
    page(ids_by_hash(&hash), offset, limit)
}

#[query(name = "listBySigner")]
fn list_by_signer(signer: Principal, offset: Nat, limit: Nat) -> Vec<Attestation> {
    page(ids_by_signer(&signer), offset, limit)
}

#[query]
fn stats() -> Stats {
    let c = config();
    Stats { total: nat(c.total_attestations), signers: nat(c.distinct_signers) }
}

#[query]
fn whoami() -> Principal {
    msg_caller()
}

// ===================================================================== space

/// Makes the calling controller the owner. Run once, right after a person
/// installs their own space; a canister nobody claims stays the community canister.
#[update]
fn claim() -> Res<Principal, ClaimError> {
    let caller = msg_caller();
    let res = match owner() {
        Some(o) => Err(ClaimError::AlreadyOwned(o)),
        None if caller == Principal::anonymous() || !is_controller(&caller) => Err(ClaimError::NotController),
        None => {
            set_config(|c| c.owner = Some(caller));
            Ok(caller)
        }
    };
    res.into()
}

#[query(name = "owner")]
fn owner_() -> Option<Principal> {
    owner()
}

#[query]
fn info() -> Info {
    let c = config();
    Info {
        owner: c.owner,
        total: nat(c.total_attestations),
        signers: nat(c.distinct_signers),
        has_signature: IMAGES.with(|m| m.borrow().contains_key(&0)),
    }
}

/// Save, replace (?image) or delete (null) the owner's signature or initials.
#[update(name = "setImage")]
fn set_image(kind: ImageKind, image: Option<NewImage>) -> Res<(), ProfileError> {
    let res = (|| {
        if owner() != Some(msg_caller()) {
            return Err(ProfileError::NotOwner);
        }
        let k = (kind == ImageKind::Initials) as u8;
        match image {
            None => {
                IMAGES.with(|m| m.borrow_mut().remove(&k));
            }
            Some(i) => {
                if i.data.len() > MAX_IMAGE_BYTES {
                    return Err(ProfileError::TooLarge { max_bytes: nat(MAX_IMAGE_BYTES as u64) });
                }
                if !matches!(i.mime.as_str(), "image/png" | "image/jpeg" | "image/webp") {
                    return Err(ProfileError::BadMime);
                }
                IMAGES.with(|m| m.borrow_mut().insert(k, ImageRec { data: i.data, mime: i.mime, updated_at: now() }));
            }
        }
        Ok(())
    })();
    res.into()
}

/// The owner's saved image. Only the owner can read it.
#[query(name = "getImage")]
fn get_image(kind: ImageKind) -> Option<Image> {
    if owner() != Some(msg_caller()) {
        return None;
    }
    let k = (kind == ImageKind::Initials) as u8;
    IMAGES.with(|m| m.borrow().get(&k)).map(|i| Image { data: i.data, mime: i.mime, updated_at: int(i.updated_at) })
}

// ================================================================= directory

/// Remembers the caller's own space so they find it again on any device.
/// The space must name the caller as its owner.
#[update(name = "registerSpace")]
async fn register_space(space: Principal) -> Res<(), RegisterError> {
    let caller = msg_caller();
    if caller == Principal::anonymous() {
        return Res::Err(RegisterError::AnonymousCaller);
    }
    let answer = ic_cdk::call::Call::bounded_wait(space, "owner").await;
    let owner: Option<Principal> = match answer.ok().and_then(|r| r.candid().ok()) {
        Some(o) => o,
        None => return Res::Err(RegisterError::Unreachable("the space did not answer".into())),
    };
    if owner != Some(caller) {
        return Res::Err(RegisterError::NotYourSpace);
    }
    DIRECTORY.with(|m| m.borrow_mut().insert(pkey(&caller), pkey(&space)));
    Res::Ok(())
}

#[query(name = "mySpace")]
fn my_space() -> Option<Principal> {
    DIRECTORY.with(|m| m.borrow().get(&pkey(&msg_caller()))).map(|k| from_pkey(&k))
}

#[query(name = "spaceOf")]
fn space_of(user: Principal) -> Option<Principal> {
    DIRECTORY.with(|m| m.borrow().get(&pkey(&user))).map(|k| from_pkey(&k))
}

// ================================================================ community

/// Cycles left in this canister. Public, so anyone can see how long the free
/// service lasts and top it up (any cycles transfer to this canister ID works).
#[query]
fn balance() -> Nat {
    Nat::from(ic_cdk::api::canister_cycle_balance())
}

/// What the caller may still do for free today on the community canister.
#[query(name = "freeQuota")]
fn free_quota() -> FreeQuota {
    let t = now();
    let day = t / DAY_NS;
    let (s, r) = FAIR_USE.with(|f| match f.borrow().get(&msg_caller()) {
        Some(&(d, s, r)) if d == day => (s, r),
        _ => (0, 0),
    });
    FreeQuota {
        community: is_community(),
        signatures_left: nat((FREE_SIGNATURES_PER_DAY - s.min(FREE_SIGNATURES_PER_DAY)) as u64),
        requests_left: nat((FREE_REQUESTS_PER_DAY - r.min(FREE_REQUESTS_PER_DAY)) as u64),
        resets_in_seconds: nat(((day + 1) * DAY_NS - t) / 1_000_000_000),
    }
}

/// Instructions used per update method since the last upgrade.
#[query(name = "callCosts")]
fn call_costs() -> Vec<CallCost> {
    COSTS.with(|c| {
        let mut v: Vec<_> = c
            .borrow()
            .iter()
            .map(|(m, &(calls, total, max))| CallCost { method: m.to_string(), calls: nat(calls), total_instructions: nat(total), max_instructions: nat(max) })
            .collect();
        v.sort_by(|a, b| a.method.cmp(&b.method));
        v
    })
}

// ============================================================ inspect_message

/// Turns away calls that would fail anyway before they cost the canister
/// anything. Cycle saving only: every method repeats its own checks.
#[inspect_message]
fn inspect() {
    let caller = msg_caller();
    let anon = caller == Principal::anonymous();
    let size = msg_arg_data().len();
    let own = owner();
    let is_owner = own == Some(caller);
    let ok = match msg_method_name().as_str() {
        "attest" => !anon && size <= 256,
        "claim" => is_controller(&caller),
        "registerSpace" => !anon && size <= 128,
        "setImage" => !anon && size <= 600_000,
        // A space only takes requests from its owner; the community canister from anyone signed in.
        "createRequest" => !anon && (own.is_none() || is_owner) && size <= 80_000,
        "putChunk" => size <= 1_049_000,
        "sendRequest" | "revokeRequest" | "extendRequest" | "deleteDocument" => !anon && size <= 256,
        "replaceLink" => !anon && size <= 512,
        // Opening a link works before signing in; signing and declining need an ID.
        "recordOpen" | "unlockKey" => size <= 512,
        "signRequest" | "declineRequest" => !anon && size <= 256,
        "setMailer" => !anon && size <= 2_048,
        "sendInvite" => !anon && size <= 6_000,
        _ => false, // queries are not accepted as update calls
    };
    if ok {
        accept_message();
    }
}

ic_cdk::export_candid!();

#[cfg(test)]
mod tests {
    /// `UPDATE_DID=1 cargo test` rewrites signatures.did from the code.
    #[test]
    fn interface_matches_signatures_did() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/signatures.did");
        let generated = super::__export_service();
        if std::env::var("UPDATE_DID").is_ok() {
            std::fs::write(path, &generated).unwrap();
        }
        let did = std::fs::read_to_string(path).unwrap();
        let (env1, s1) = candid_parser::utils::CandidSource::Text(&did).load().unwrap();
        let (env2, s2) = candid_parser::utils::CandidSource::Text(&generated).load().unwrap();
        let mut gamma = std::collections::HashSet::new();
        let mut env = env1.clone();
        let s2 = env.merge_type(env2, s2.unwrap());
        candid::types::subtype::equal(&mut gamma, &env, &s1.unwrap(), &s2).unwrap_or_else(|e| panic!("signatures.did is out of date:\n{e}\n\n{generated}"));
    }
}
