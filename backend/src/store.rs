//! Stable-memory layout. Everything lives in stable structures, so upgrades
//! never serialize the whole state (no pre/post-upgrade hooks, no size limit),
//! and each call touches only the entries it needs.
use candid::{CandidType, Decode, Encode, Principal};
use ic_stable_structures::memory_manager::{MemoryId, MemoryManager, VirtualMemory};
use ic_stable_structures::storable::Bound;
use ic_stable_structures::{DefaultMemoryImpl, StableBTreeMap, StableCell, Storable};
use serde::Deserialize;
use std::borrow::Cow;
use std::cell::RefCell;

pub type Mem = VirtualMemory<DefaultMemoryImpl>;

/// Candid-encoded values (unbounded size).
macro_rules! candid_storable {
    ($t:ty) => {
        impl Storable for $t {
            fn to_bytes(&self) -> Cow<'_, [u8]> {
                Cow::Owned(Encode!(self).expect("encode"))
            }
            fn into_bytes(self) -> Vec<u8> {
                Encode!(&self).expect("encode")
            }
            fn from_bytes(bytes: Cow<[u8]>) -> Self {
                Decode!(bytes.as_ref(), Self).expect("decode")
            }
            const BOUND: Bound = Bound::Unbounded;
        }
    };
}

#[derive(CandidType, Deserialize, Clone, Debug, Default)]
pub struct Config {
    /// Set: one person's own space. None: the shared community canister.
    pub owner: Option<Principal>,
    pub next_request: u64,
    pub total_attestations: u64,
    pub distinct_signers: u64,
}
candid_storable!(Config);
candid_storable!(crate::mail::MailerCell);

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct AttRec {
    pub signer: Principal,
    pub document_hash: Vec<u8>,
    pub original_hash: Option<Vec<u8>>,
    pub timestamp: u64,
}
candid_storable!(AttRec);

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ImageRec {
    pub data: Vec<u8>,
    pub mime: String,
    pub updated_at: u64,
}
candid_storable!(ImageRec);

#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReqStatus {
    Draft,
    Open,
    Completed,
    Declined,
    Revoked,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum SlotState {
    Pending,
    Signed { at: u64, by: Principal, hash: Vec<u8> },
    Declined { at: u64 },
}

/// A signed version being uploaded, before `signRequest`.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Staged {
    pub base_version: u64,
    /// Chunk generation the upload is stored under.
    pub gen: u64,
    pub received: Vec<bool>,
    pub bytes: u64,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Slot {
    pub order: u64,
    /// SHA-256 of the link secret. The secret itself is never stored.
    pub secret_hash: Vec<u8>,
    pub expected: Option<Principal>,
    /// The first signed-in ID to use the link.
    pub bound_to: Option<Principal>,
    pub state: SlotState,
    pub opened: bool,
    pub last_view_logged: u64,
    pub staged: Option<Staged>,
    /// Access code: (verifier, wrapped document key). Optional so older records still decode.
    pub code: Option<(Vec<u8>, Vec<u8>)>,
    pub wrong_codes: Option<u32>,
    /// Invites emailed for this link.
    pub invites: Option<u32>,
}

/// A request without its document, details and trail (those have their own maps).
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Request {
    pub id: u64,
    pub owner: Principal,
    pub created_at: u64,
    pub expires_at: u64,
    pub status: ReqStatus,
    pub original_hash: Vec<u8>,
    pub current_hash: Vec<u8>,
    pub version: u64,
    /// Chunk generation of the current version, and the next free one.
    pub gen: u64,
    pub next_gen: u64,
    /// Chunks of the current version; 0 once the document is deleted.
    pub chunk_count: u32,
    pub size: u64,
    pub events: u64,
    pub slots: Vec<Slot>,
}
candid_storable!(Request);

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct EventRec {
    pub at: u64,
    pub kind: crate::types::EventKind,
    pub slot: Option<u32>,
    pub by: Option<Principal>,
    pub hash: Option<Vec<u8>>,
    pub version: u64,
}
candid_storable!(EventRec);

/// Fixed-size key for a principal (length byte + up to 29 bytes).
pub fn pkey(p: &Principal) -> [u8; 30] {
    let b = p.as_slice();
    let mut k = [0u8; 30];
    k[0] = b.len() as u8;
    k[1..1 + b.len()].copy_from_slice(b);
    k
}
pub fn from_pkey(k: &[u8; 30]) -> Principal {
    Principal::from_slice(&k[1..1 + k[0] as usize])
}

pub fn join<const N: usize>(parts: &[&[u8]]) -> [u8; N] {
    let mut k = [0u8; N];
    let mut o = 0;
    for p in parts {
        k[o..o + p.len()].copy_from_slice(p);
        o += p.len();
    }
    k
}

pub fn chunk_key(id: u64, gen: u64, idx: u32) -> [u8; 20] {
    join(&[&id.to_be_bytes(), &gen.to_be_bytes(), &idx.to_be_bytes()])
}

thread_local! {
    static MM: RefCell<MemoryManager<DefaultMemoryImpl>> = RefCell::new(MemoryManager::init(DefaultMemoryImpl::default()));
    pub static CONFIG: RefCell<StableCell<Config, Mem>> = RefCell::new(StableCell::init(mem(0), Config::default()));
    /// id -> signature record
    pub static ATTESTATIONS: RefCell<StableBTreeMap<u64, AttRec, Mem>> = RefCell::new(StableBTreeMap::init(mem(1)));
    /// hash (32) ++ id (8): records naming that hash as signed or original file
    pub static BY_HASH: RefCell<StableBTreeMap<[u8; 40], (), Mem>> = RefCell::new(StableBTreeMap::init(mem(2)));
    /// principal (30) ++ id (8)
    pub static BY_SIGNER: RefCell<StableBTreeMap<[u8; 38], (), Mem>> = RefCell::new(StableBTreeMap::init(mem(3)));
    /// user -> their own space (shared canister only)
    pub static DIRECTORY: RefCell<StableBTreeMap<[u8; 30], [u8; 30], Mem>> = RefCell::new(StableBTreeMap::init(mem(4)));
    /// 0: signature, 1: initials (a space's owner only)
    pub static IMAGES: RefCell<StableBTreeMap<u8, ImageRec, Mem>> = RefCell::new(StableBTreeMap::init(mem(5)));
    pub static REQUESTS: RefCell<StableBTreeMap<u64, Request, Mem>> = RefCell::new(StableBTreeMap::init(mem(6)));
    /// id -> encrypted title, signer names and field layout
    pub static META: RefCell<StableBTreeMap<u64, Vec<u8>, Mem>> = RefCell::new(StableBTreeMap::init(mem(7)));
    /// id ++ generation ++ index -> encrypted chunk
    pub static CHUNKS: RefCell<StableBTreeMap<[u8; 20], Vec<u8>, Mem>> = RefCell::new(StableBTreeMap::init(mem(8)));
    /// id ++ sequence -> audit event
    pub static EVENTS: RefCell<StableBTreeMap<[u8; 16], EventRec, Mem>> = RefCell::new(StableBTreeMap::init(mem(9)));
    /// owner (30) ++ id (8): each person's requests
    pub static BY_OWNER: RefCell<StableBTreeMap<[u8; 38], (), Mem>> = RefCell::new(StableBTreeMap::init(mem(10)));
    /// Email service settings (see mail.rs).
    pub static MAILER: RefCell<StableCell<crate::mail::MailerCell, Mem>> = RefCell::new(StableCell::init(mem(11), crate::mail::MailerCell(None)));
    /// Bytes of encrypted documents held in CHUNKS, all requests together.
    pub static STORED: RefCell<StableCell<u64, Mem>> = RefCell::new(StableCell::init(mem(12), 0));
}

fn mem(id: u8) -> Mem {
    MM.with(|m| m.borrow().get(MemoryId::new(id)))
}

pub fn config() -> Config {
    CONFIG.with(|c| c.borrow().get().clone())
}
pub fn set_config(f: impl FnOnce(&mut Config)) {
    CONFIG.with(|c| {
        let mut cfg = c.borrow().get().clone();
        f(&mut cfg);
        c.borrow_mut().set(cfg);
    });
}

/// Bytes of encrypted documents stored right now.
pub fn stored_bytes() -> u64 {
    STORED.with(|s| *s.borrow().get())
}
fn add_stored(plus: u64, minus: u64) {
    STORED.with(|s| {
        let v = s.borrow().get().saturating_add(plus).saturating_sub(minus);
        s.borrow_mut().set(v);
    });
}

/// Stores one chunk (replacing any chunk under the same key) and keeps the byte count.
pub fn put_chunk_bytes(key: [u8; 20], data: Vec<u8>) {
    let len = data.len() as u64;
    let old = CHUNKS.with(|c| c.borrow_mut().insert(key, data)).map_or(0, |b| b.len() as u64);
    add_stored(len, old);
}

pub fn delete_chunks(id: u64, gen: u64) {
    let freed = CHUNKS.with(|c| {
        let mut c = c.borrow_mut();
        let keys: Vec<_> = c.range(chunk_key(id, gen, 0)..=chunk_key(id, gen, u32::MAX)).map(|e| *e.key()).collect();
        keys.into_iter().filter_map(|k| c.remove(&k)).map(|b| b.len() as u64).sum::<u64>()
    });
    add_stored(0, freed);
}
