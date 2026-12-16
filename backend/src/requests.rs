//! Send for signature. The sender prepares an encrypted document, names who
//! signs and in which order, and shares one link per signer. Each signer opens
//! their link, signs in their own browser with Internet Identity and uploads
//! the newly signed (still encrypted) version. Every step goes into the
//! request's audit trail, time-stamped by the Internet Computer, and each
//! signature is also an ordinary signature record (see `attest`).
//!
//! The canister only ever holds ciphertext. The key travels only in the `#`
//! part of the links, which browsers never send to any server.
use crate::store::*;
use crate::types::*;
use crate::{append_attestation, int, is_community, meter, nat, now, owner, prune, take_free, take_global, until_tomorrow, valid_hash, Use, COMMUNITY_STORAGE_BYTES, DAY_NS};
use candid::{Nat, Principal};
use ic_cdk::api::msg_caller;
use ic_cdk::{query, update};
use serde_bytes::ByteBuf;
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;

/// Largest chunk of ciphertext per call (the ingress limit is 2 MiB).
pub const CHUNK_BYTES: u64 = 1_048_576;
/// Largest document in a person's own space, and on the free community canister.
pub const MAX_DOC_BYTES: u64 = 32 * CHUNK_BYTES;
pub const FREE_MAX_DOC_BYTES: u64 = 5 * CHUNK_BYTES;
pub const MAX_META_BYTES: usize = 65_536;
pub const MAX_SIGNERS: usize = 20;
pub const MAX_TTL_NS: u64 = 366 * DAY_NS;
pub const FREE_MAX_TTL_NS: u64 = 31 * DAY_NS;
/// Writes one signing link may make per hour (opening, uploading, signing).
pub const LINK_CALLS: u32 = 120;
/// Wrong access codes allowed per link before it locks.
pub const CODE_TRIES: u32 = 5;
const LINK_WINDOW_NS: u64 = 3_600_000_000_000;
/// A repeat view is logged at most this often per link.
const VIEW_GAP_NS: u64 = 600_000_000_000;
/// Community canister: encrypted copies are deleted this long after a request's links
/// expire (whatever its state), and unsent drafts after a day. The audit trail stays.
pub const FREE_KEEP_NS: u64 = 30 * DAY_NS;
pub const DRAFT_KEEP_NS: u64 = DAY_NS;
/// Requests looked at per sweep.
const SWEEP_BATCH: usize = 10;

thread_local! {
    /// Per-link write budgets. An upgrade only resets them.
    static LINK_BUDGET: RefCell<HashMap<(u64, u32), (u64, u32)>> = RefCell::new(HashMap::new());
    /// Where the next sweep for old documents starts.
    static SWEEP_NEXT: RefCell<u64> = const { RefCell::new(0) };
}

/// Community canister: room for `bytes` more of encrypted documents, within the
/// storage budget and everyone's upload allowance for today.
fn take_room(bytes: u64) -> R<()> {
    if !is_community() {
        return Ok(());
    }
    if stored_bytes() + bytes > COMMUNITY_STORAGE_BYTES || !take_global(Use::Bytes(bytes)) {
        return Err(RequestError::RateLimited { retry_after_seconds: nat(until_tomorrow()) });
    }
    Ok(())
}

/// Community canister: deletes the encrypted copies of a few old requests (drafts
/// after a day, everything else 30 days after its links expire). Runs a little on
/// each new request, so no timer is needed. The audit trail stays.
fn sweep(t: u64) {
    if !is_community() {
        return;
    }
    let from = SWEEP_NEXT.with(|n| *n.borrow());
    let ids: Vec<u64> = REQUESTS.with(|m| m.borrow().range(from..).take(SWEEP_BATCH).map(|e| *e.key()).collect());
    let next = ids.last().map_or(0, |l| l + 1);
    for id in ids {
        let Ok(mut r) = load(id) else { continue };
        let holds = r.chunk_count > 0 || r.slots.iter().any(|s| s.staged.is_some());
        let due = match r.status {
            ReqStatus::Draft => t > r.created_at.saturating_add(DRAFT_KEEP_NS),
            _ => t > r.expires_at.saturating_add(FREE_KEEP_NS),
        };
        if holds && due {
            delete_chunks(r.id, r.gen);
            r.chunk_count = 0;
            drop_staged(&mut r);
            if r.status == ReqStatus::Draft {
                r.status = ReqStatus::Revoked;
            }
            log_event(&mut r, t, EventKind::DocumentDeleted, None, None, None);
            save(&r);
        }
    }
    SWEEP_NEXT.with(|n| *n.borrow_mut() = next);
}

type R<T> = Result<T, RequestError>;

fn u(n: &Nat) -> u64 {
    u64::try_from(n.0.clone()).unwrap_or(u64::MAX)
}
fn invalid(msg: &str) -> RequestError {
    RequestError::Invalid(msg.into())
}
fn too_large(max: u64) -> RequestError {
    RequestError::TooLarge { max_bytes: nat(max) }
}
fn owner_key(p: &Principal, id: u64) -> [u8; 38] {
    join(&[&pkey(p), &id.to_be_bytes()])
}

fn load(id: u64) -> R<Request> {
    REQUESTS.with(|m| m.borrow().get(&id)).ok_or(RequestError::NotFound)
}
fn save(r: &Request) {
    REQUESTS.with(|m| m.borrow_mut().insert(r.id, r.clone()));
}

pub(crate) fn log_event(r: &mut Request, at: u64, kind: EventKind, slot: Option<u32>, by: Option<Principal>, hash: Option<Vec<u8>>) {
    let key: [u8; 16] = join(&[&r.id.to_be_bytes(), &r.events.to_be_bytes()]);
    EVENTS.with(|m| m.borrow_mut().insert(key, EventRec { at, kind, slot, by, hash, version: r.version }));
    r.events += 1;
}

fn effective(r: &Request, t: u64) -> Status {
    match r.status {
        ReqStatus::Open if t > r.expires_at => Status::Expired,
        ReqStatus::Open => Status::Open,
        ReqStatus::Draft => Status::Draft,
        ReqStatus::Completed => Status::Completed,
        ReqStatus::Declined => Status::Declined,
        ReqStatus::Revoked => Status::Revoked,
    }
}

fn is_signed(s: &Slot) -> bool {
    matches!(s.state, SlotState::Signed { .. })
}

/// True when the slot is pending and everyone with a lower order has signed.
fn turn_of(r: &Request, slot: usize) -> bool {
    let me = &r.slots[slot];
    me.state == SlotState::Pending && r.slots.iter().all(|s| s.order >= me.order || is_signed(s))
}

/// The slot this link opens, if its secret matches.
fn slot_for(r: &Request, link: &LinkAuth) -> R<usize> {
    let i = u(&link.slot) as usize;
    if i >= r.slots.len() || link.secret.len() < 16 || link.secret.len() > 64 {
        return Err(RequestError::BadLink);
    }
    if Sha256::digest(&link.secret).as_slice() != r.slots[i].secret_hash.as_slice() {
        return Err(RequestError::BadLink);
    }
    Ok(i)
}

/// Binds the slot to the caller on first use, or checks it is the same person.
fn bind(s: &mut Slot, caller: Principal) -> bool {
    if caller == Principal::anonymous() {
        return true;
    }
    if matches!(s.expected, Some(p) if p != caller) {
        return false;
    }
    match s.bound_to {
        Some(p) => p == caller,
        None => {
            s.bound_to = Some(caller);
            true
        }
    }
}

fn take_link_call(id: u64, slot: usize, t: u64) -> R<()> {
    LINK_BUDGET.with(|b| {
        let mut b = b.borrow_mut();
        prune(&mut b, |_, e| t - e.0 < LINK_WINDOW_NS);
        let e = b.entry((id, slot as u32)).or_insert((t, 0));
        if t - e.0 >= LINK_WINDOW_NS {
            *e = (t, 0);
        }
        if e.1 >= LINK_CALLS {
            return Err(RequestError::RateLimited { retry_after_seconds: nat((LINK_WINDOW_NS - (t - e.0)) / 1_000_000_000 + 1) });
        }
        e.1 += 1;
        Ok(())
    })
}

/// The caller's own request.
fn own(caller: Principal, id: u64) -> R<Request> {
    let r = load(id)?;
    if r.owner != caller || caller == Principal::anonymous() {
        return Err(RequestError::NotOwner);
    }
    Ok(r)
}

/// The request and the caller's slot (None for the sender), checked for reading.
fn readable(caller: Principal, id: u64, link: &Option<LinkAuth>, t: u64) -> R<(Request, Option<usize>)> {
    let r = load(id)?;
    match link {
        None if r.owner == caller && caller != Principal::anonymous() => Ok((r, None)),
        None => Err(RequestError::NotOwner),
        Some(l) => {
            let i = slot_for(&r, l)?;
            // Once a signer has signed in on their link, nobody else can use it.
            if matches!(r.slots[i].bound_to, Some(p) if p != caller) {
                return Err(RequestError::WrongSigner);
            }
            match effective(&r, t) {
                Status::Draft | Status::Revoked => Err(RequestError::Closed),
                Status::Expired => Err(RequestError::Expired),
                _ => Ok((r, Some(i))),
            }
        }
    }
}

#[derive(PartialEq, Clone, Copy)]
enum Act {
    Open,
    Unlock,
    Sign,
}

/// A signer's link, checked for writing: open request, valid link, within budget.
/// The first signed-in ID to use a link is bound to it. A link with an access
/// code is only bound by entering the right code, so someone holding a leaked
/// link can't take it over.
fn writable(caller: Principal, id: u64, link: &LinkAuth, t: u64, act: Act) -> R<(Request, usize)> {
    let mut r = load(id)?;
    let i = slot_for(&r, link)?;
    match effective(&r, t) {
        Status::Open => {}
        Status::Expired => return Err(RequestError::Expired),
        _ => return Err(RequestError::Closed),
    }
    take_link_call(id, i, t)?;
    let s = &mut r.slots[i];
    if s.code.is_some() {
        match s.bound_to {
            Some(p) if p != caller => return Err(RequestError::WrongSigner),
            None if act == Act::Sign => return Err(invalid("unlock this link with its access code while signed in")),
            _ => {}
        }
    } else if !bind(s, caller) {
        return Err(RequestError::WrongSigner);
    }
    Ok((r, i))
}

fn missing(r: &Request) -> u64 {
    CHUNKS.with(|c| {
        let c = c.borrow();
        (0..r.chunk_count).filter(|&i| !c.contains_key(&chunk_key(r.id, r.gen, i))).count() as u64
    })
}

fn slot_view(i: usize, s: &Slot) -> SlotView {
    let (state, at, by, hash) = match &s.state {
        SlotState::Pending => (SlotStateView::Pending, None, None, None),
        SlotState::Signed { at, by, hash } => (SlotStateView::Signed, Some(int(*at)), Some(*by), Some(hash.clone())),
        SlotState::Declined { at } => (SlotStateView::Declined, Some(int(*at)), None, None),
    };
    SlotView {
        slot: nat(i as u64),
        order: nat(s.order),
        state,
        at,
        by,
        hash,
        bound_to: s.bound_to,
        opened: s.opened,
        has_code: s.code.is_some(),
        code_locked: s.wrong_codes.unwrap_or(0) >= CODE_TRIES,
    }
}

fn view(r: &Request, you: Option<usize>, t: u64) -> RequestView {
    let status = effective(r, t);
    RequestView {
        id: nat(r.id),
        status,
        created_at: int(r.created_at),
        expires_at: int(r.expires_at),
        original_hash: r.original_hash.clone(),
        current_hash: r.current_hash.clone(),
        version: nat(r.version),
        size: nat(r.size),
        chunk_count: nat(r.chunk_count as u64),
        has_document: r.chunk_count > 0,
        meta: META.with(|m| m.borrow().get(&r.id)).unwrap_or_default(),
        signers: r.slots.iter().enumerate().map(|(i, s)| slot_view(i, s)).collect(),
        you: you.map(|i| nat(i as u64)),
        your_turn: you.is_some_and(|i| status == Status::Open && turn_of(r, i)),
    }
}

fn drop_staged(r: &mut Request) {
    for s in r.slots.iter_mut() {
        if let Some(st) = s.staged.take() {
            delete_chunks(r.id, st.gen);
        }
    }
}

// ---------------------------------------------------------------- sender

/// Start a request (draft). Upload the encrypted document with `putChunk`, then `sendRequest`.
#[update(name = "createRequest")]
fn create_request(req: NewRequest) -> Res<Nat, RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let t = now();
        let community = is_community();
        if caller == Principal::anonymous() || (!community && owner() != Some(caller)) {
            return Err(RequestError::NotOwner);
        }
        let (max_doc, max_ttl) = if community { (FREE_MAX_DOC_BYTES, FREE_MAX_TTL_NS) } else { (MAX_DOC_BYTES, MAX_TTL_NS) };
        let size = u(&req.size);
        let expires_at = u64::try_from(req.expires_at.0.clone()).unwrap_or(0);
        if !valid_hash(&req.original_hash) {
            return Err(invalid("originalHash must be a 32-byte SHA-256 digest"));
        }
        if size == 0 || size > max_doc {
            return Err(too_large(max_doc));
        }
        if u(&req.chunk_count) != size.div_ceil(CHUNK_BYTES) {
            return Err(invalid("chunkCount does not match size"));
        }
        if req.meta.len() > MAX_META_BYTES {
            return Err(too_large(MAX_META_BYTES as u64));
        }
        if req.signers.is_empty() || req.signers.len() > MAX_SIGNERS {
            return Err(RequestError::Invalid(format!("a request needs 1 to {MAX_SIGNERS} signers")));
        }
        if expires_at <= t || expires_at > t + max_ttl {
            return Err(RequestError::Invalid(format!("links can work for at most {} days", max_ttl / DAY_NS)));
        }
        if req.signers.iter().any(|s| !valid_hash(&s.secret_hash)) {
            return Err(invalid("secretHash must be a 32-byte SHA-256 digest"));
        }
        if req.signers.iter().any(|s| s.code.as_ref().is_some_and(|c| !valid_code(c))) {
            return Err(invalid("an access code needs a 32-byte verifier and a wrapped key of at most 128 bytes"));
        }
        if community {
            sweep(t);
            if stored_bytes() + size > COMMUNITY_STORAGE_BYTES {
                return Err(RequestError::RateLimited { retry_after_seconds: nat(until_tomorrow()) });
            }
            if let Some(wait) = take_free(caller, false) {
                return Err(RequestError::RateLimited { retry_after_seconds: nat(wait) });
            }
        }
        let id = config().next_request;
        set_config(|c| c.next_request += 1);
        let mut r = Request {
            id,
            owner: caller,
            created_at: t,
            expires_at,
            status: ReqStatus::Draft,
            original_hash: req.original_hash.clone(),
            current_hash: req.original_hash.clone(),
            version: 0,
            gen: 0,
            next_gen: 1,
            chunk_count: size.div_ceil(CHUNK_BYTES) as u32,
            size,
            events: 0,
            slots: req
                .signers
                .into_iter()
                .map(|s| Slot {
                    order: u(&s.order),
                    secret_hash: s.secret_hash,
                    expected: s.expected,
                    bound_to: None,
                    state: SlotState::Pending,
                    opened: false,
                    last_view_logged: 0,
                    staged: None,
                    code: s.code.map(|c| (c.verifier, c.wrapped_key)),
                    wrong_codes: None,
                    invites: None,
                })
                .collect(),
        };
        log_event(&mut r, t, EventKind::Created, None, Some(caller), Some(req.original_hash));
        META.with(|m| m.borrow_mut().insert(id, req.meta));
        BY_OWNER.with(|m| m.borrow_mut().insert(owner_key(&caller, id), ()));
        save(&r);
        Ok(nat(id))
    })();
    meter("createRequest");
    res.into()
}

/// Upload one chunk of ciphertext. The sender fills a draft (link = null);
/// a signer uploads their signed version (with their link) before `signRequest`.
/// Index 0 starts a new upload.
#[update(name = "putChunk")]
fn put_chunk(id: Nat, link: Option<LinkAuth>, index: Nat, total: Nat, data: ByteBuf) -> Res<(), RequestError> {
    // ByteBuf: a blob decodes as one copy, not byte by byte (far fewer instructions).
    let data = data.into_vec();
    let res = (|| {
        let caller = msg_caller();
        let t = now();
        let (id, index, total) = (u(&id), u(&index), u(&total));
        if data.is_empty() || data.len() as u64 > CHUNK_BYTES {
            return Err(too_large(CHUNK_BYTES));
        }
        match link {
            None => {
                let r = own(caller, id)?;
                if r.status != ReqStatus::Draft {
                    return Err(RequestError::Closed);
                }
                if index >= r.chunk_count as u64 || total != r.chunk_count as u64 {
                    return Err(invalid("chunk index out of range"));
                }
                take_room(data.len() as u64)?;
                put_chunk_bytes(chunk_key(id, r.gen, index as u32), data);
                Ok(())
            }
            Some(l) => {
                let (mut r, i) = writable(caller, id, &l, t, Act::Sign)?;
                let cap = if is_community() { FREE_MAX_DOC_BYTES } else { MAX_DOC_BYTES };
                let max_bytes = cap.min((2 * r.size).max(r.size + 4 * CHUNK_BYTES));
                if caller == Principal::anonymous() {
                    return Err(RequestError::SignInRequired);
                }
                if !turn_of(&r, i) {
                    return Err(if is_signed(&r.slots[i]) { RequestError::AlreadySigned } else { RequestError::NotYourTurn });
                }
                if total == 0 || total.saturating_mul(CHUNK_BYTES) > max_bytes + CHUNK_BYTES || index >= total {
                    return Err(too_large(max_bytes));
                }
                // Before anything changes, so a refusal leaves the upload as it was.
                take_room(data.len() as u64)?;
                if index == 0 {
                    if let Some(old) = r.slots[i].staged.take() {
                        delete_chunks(id, old.gen);
                    }
                    let gen = r.next_gen;
                    r.next_gen += 1;
                    r.slots[i].staged = Some(Staged { base_version: r.version, gen, received: vec![false; total as usize], bytes: 0 });
                }
                let st = r.slots[i].staged.as_mut().ok_or_else(|| invalid("start the upload with chunk 0"))?;
                if st.received.len() as u64 != total {
                    return Err(invalid("total changed during the upload"));
                }
                let key = chunk_key(id, st.gen, index as u32);
                let before = CHUNKS.with(|c| c.borrow().get(&key)).map_or(0, |b| b.len() as u64);
                let bytes = st.bytes - before + data.len() as u64;
                if bytes > max_bytes {
                    return Err(too_large(max_bytes));
                }
                put_chunk_bytes(key, data);
                st.bytes = bytes;
                st.received[index as usize] = true;
                save(&r);
                Ok(())
            }
        }
    })();
    meter("putChunk");
    res.into()
}

/// Opens a draft whose document is fully uploaded. Links work from now on.
#[update(name = "sendRequest")]
fn send_request(id: Nat) -> Res<RequestView, RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let mut r = own(caller, u(&id))?;
        let t = now();
        if r.status != ReqStatus::Draft {
            return Err(RequestError::Closed);
        }
        let m = missing(&r);
        if m > 0 {
            return Err(RequestError::Incomplete { missing: nat(m) });
        }
        r.status = ReqStatus::Open;
        let h = r.original_hash.clone();
        log_event(&mut r, t, EventKind::Sent, None, Some(caller), Some(h));
        save(&r);
        Ok(view(&r, None, t))
    })();
    meter("sendRequest");
    res.into()
}

/// Stops a request: links stop working and the encrypted document is deleted.
/// The audit trail stays.
#[update(name = "revokeRequest")]
fn revoke_request(id: Nat) -> Res<(), RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let mut r = own(caller, u(&id))?;
        if !matches!(r.status, ReqStatus::Open | ReqStatus::Draft) {
            return Err(RequestError::Closed);
        }
        r.status = ReqStatus::Revoked;
        delete_chunks(r.id, r.gen);
        r.chunk_count = 0;
        drop_staged(&mut r);
        log_event(&mut r, now(), EventKind::Revoked, None, Some(caller), None);
        save(&r);
        Ok(())
    })();
    meter("revokeRequest");
    res.into()
}

/// Replaces one signer's link; the old one stops working at once.
#[update(name = "replaceLink")]
fn replace_link(id: Nat, slot: Nat, secret_hash: Vec<u8>, code: Option<CodeLock>) -> Res<(), RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let mut r = own(caller, u(&id))?;
        let i = u(&slot) as usize;
        if !matches!(r.status, ReqStatus::Open | ReqStatus::Draft) {
            return Err(RequestError::Closed);
        }
        if i >= r.slots.len() {
            return Err(RequestError::NotFound);
        }
        if !valid_hash(&secret_hash) {
            return Err(invalid("secretHash must be a 32-byte SHA-256 digest"));
        }
        if is_signed(&r.slots[i]) {
            return Err(RequestError::AlreadySigned);
        }
        if code.as_ref().is_some_and(|c| !valid_code(c)) {
            return Err(invalid("an access code needs a 32-byte verifier and a wrapped key of at most 128 bytes"));
        }
        if let Some(st) = r.slots[i].staged.take() {
            delete_chunks(r.id, st.gen);
        }
        let s = &mut r.slots[i];
        s.secret_hash = secret_hash;
        s.bound_to = None;
        s.state = SlotState::Pending;
        s.code = code.map(|c| (c.verifier, c.wrapped_key));
        s.wrong_codes = None;
        LINK_BUDGET.with(|b| b.borrow_mut().remove(&(r.id, i as u32)));
        log_event(&mut r, now(), EventKind::LinkReplaced, Some(i as u32), Some(caller), None);
        save(&r);
        Ok(())
    })();
    meter("replaceLink");
    res.into()
}

#[update(name = "extendRequest")]
fn extend_request(id: Nat, expires_at: candid::Int) -> Res<(), RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let mut r = own(caller, u(&id))?;
        let t = now();
        let max_ttl = if is_community() { FREE_MAX_TTL_NS } else { MAX_TTL_NS };
        let e = u64::try_from(expires_at.0).unwrap_or(0);
        if r.status != ReqStatus::Open {
            return Err(RequestError::Closed);
        }
        if e <= t || e > t + max_ttl {
            return Err(RequestError::Invalid(format!("links can work for at most {} days", max_ttl / DAY_NS)));
        }
        r.expires_at = e;
        log_event(&mut r, t, EventKind::Extended, None, Some(caller), None);
        save(&r);
        Ok(())
    })();
    meter("extendRequest");
    res.into()
}

/// Deletes the encrypted document of a finished request to free space.
/// The audit trail and signature records stay.
#[update(name = "deleteDocument")]
fn delete_document(id: Nat) -> Res<(), RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let mut r = own(caller, u(&id))?;
        let t = now();
        if effective(&r, t) == Status::Open {
            return Err(invalid("revoke the request first"));
        }
        if r.status == ReqStatus::Draft {
            r.status = ReqStatus::Revoked;
        }
        delete_chunks(r.id, r.gen);
        r.chunk_count = 0;
        drop_staged(&mut r);
        log_event(&mut r, t, EventKind::DocumentDeleted, None, Some(caller), None);
        save(&r);
        Ok(())
    })();
    meter("deleteDocument");
    res.into()
}

/// The caller's requests, newest first.
#[query(name = "listRequests")]
fn list_requests(offset: Nat, limit: Nat) -> Vec<RequestSummary> {
    let caller = msg_caller();
    if caller == Principal::anonymous() {
        return vec![];
    }
    let t = now();
    let ids: Vec<u64> = BY_OWNER.with(|m| {
        m.borrow().range(owner_key(&caller, 0)..=owner_key(&caller, u64::MAX)).map(|e| u64::from_be_bytes(e.key()[30..].try_into().unwrap())).collect()
    });
    ids.into_iter()
        .rev()
        .skip(u(&offset) as usize)
        .take(u(&limit).min(100) as usize)
        .filter_map(|id| load(id).ok())
        .map(|r| RequestSummary {
            id: nat(r.id),
            status: effective(&r, t),
            created_at: int(r.created_at),
            expires_at: int(r.expires_at),
            signed: nat(r.slots.iter().filter(|s| is_signed(s)).count() as u64),
            signers: nat(r.slots.len() as u64),
            meta: META.with(|m| m.borrow().get(&r.id)).unwrap_or_default(),
        })
        .collect()
}

// ------------------------------------------------------ sender and signers

/// The request as the sender (link = null) or a signer sees it. Free (query).
#[query(name = "openRequest")]
fn open_request(id: Nat, link: Option<LinkAuth>) -> Res<RequestView, RequestError> {
    let t = now();
    readable(msg_caller(), u(&id), &link, t).map(|(r, you)| view(&r, you, t)).into()
}

/// One chunk of the current encrypted version. Free (query).
#[query(name = "getChunk")]
fn get_chunk(id: Nat, link: Option<LinkAuth>, index: Nat) -> Res<ByteBuf, RequestError> {
    (|| {
        let (r, _) = readable(msg_caller(), u(&id), &link, now())?;
        let i = u(&index);
        if i >= r.chunk_count as u64 {
            return Err(RequestError::NotFound);
        }
        CHUNKS.with(|c| c.borrow().get(&chunk_key(r.id, r.gen, i as u32))).map(ByteBuf::from).ok_or_else(|| RequestError::Incomplete { missing: nat(missing(&r)) })
    })()
    .into()
}

/// Every event of the request, oldest first. Free (query).
/// Signers keep access to the trail after the request closes.
#[query(name = "auditTrail")]
fn audit_trail(id: Nat, link: Option<LinkAuth>) -> Res<Vec<Event>, RequestError> {
    (|| {
        let caller = msg_caller();
        let r = load(u(&id))?;
        match &link {
            None if r.owner == caller && caller != Principal::anonymous() => {}
            None => return Err(RequestError::NotOwner),
            Some(l) => {
                let i = slot_for(&r, l)?;
                if matches!(r.slots[i].bound_to, Some(p) if p != caller) {
                    return Err(RequestError::WrongSigner);
                }
            }
        }
        let from: [u8; 16] = join(&[&r.id.to_be_bytes(), &0u64.to_be_bytes()]);
        let to: [u8; 16] = join(&[&r.id.to_be_bytes(), &u64::MAX.to_be_bytes()]);
        Ok(EVENTS.with(|m| {
            m.borrow()
                .range(from..=to)
                .map(|e| {
                    let v = e.value();
                    Event { at: int(v.at), kind: v.kind, slot: v.slot.map(|s| nat(s as u64)), by: v.by, hash: v.hash, version: nat(v.version) }
                })
                .collect()
        }))
    })()
    .into()
}

// ------------------------------------------------------------------ signers

fn valid_code(c: &CodeLock) -> bool {
    valid_hash(&c.verifier) && !c.wrapped_key.is_empty() && c.wrapped_key.len() <= 128
}

/// Hands out the wrapped document key to someone who knows the link's access
/// code. After 5 wrong codes the link locks until the sender replaces it.
#[update(name = "unlockKey")]
fn unlock_key(id: Nat, link: LinkAuth, verifier: Vec<u8>) -> Res<ByteBuf, RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let t = now();
        let (mut r, i) = writable(caller, u(&id), &link, t, Act::Unlock)?;
        let by = (caller != Principal::anonymous()).then_some(caller);
        let s = &mut r.slots[i];
        let Some((expected, wrapped)) = s.code.clone() else {
            save(&r);
            return Err(invalid("this link has no access code"));
        };
        let wrong = s.wrong_codes.unwrap_or(0);
        if wrong >= CODE_TRIES {
            save(&r);
            return Err(RequestError::CodeLocked);
        }
        if verifier != expected {
            s.wrong_codes = Some(wrong + 1);
            log_event(&mut r, t, EventKind::WrongCode, Some(i as u32), by, None);
            save(&r);
            return Err(RequestError::WrongCode { attempts_left: nat((CODE_TRIES - wrong - 1) as u64) });
        }
        s.wrong_codes = None;
        if !bind(s, caller) {
            save(&r);
            return Err(RequestError::WrongSigner);
        }
        log_event(&mut r, t, EventKind::Unlocked, Some(i as u32), by, None);
        save(&r);
        Ok(ByteBuf::from(wrapped))
    })();
    meter("unlockKey");
    res.into()
}

/// Logs that a signer opened their link. The first signed-in ID to open it is
/// bound to it. Repeat views are logged at most every 10 minutes.
#[update(name = "recordOpen")]
fn record_open(id: Nat, link: LinkAuth) -> Res<RequestView, RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let t = now();
        let (mut r, i) = writable(caller, u(&id), &link, t, Act::Open)?;
        let by = (caller != Principal::anonymous()).then_some(caller);
        let h = Some(r.current_hash.clone());
        if !r.slots[i].opened {
            r.slots[i].opened = true;
            r.slots[i].last_view_logged = t;
            log_event(&mut r, t, EventKind::Opened, Some(i as u32), by, h);
        } else if t - r.slots[i].last_view_logged >= VIEW_GAP_NS {
            r.slots[i].last_view_logged = t;
            log_event(&mut r, t, EventKind::Viewed, Some(i as u32), by, h);
        }
        save(&r);
        Ok(view(&r, Some(i), t))
    })();
    meter("recordOpen");
    res.into()
}

/// Signs: the uploaded version becomes the current document, and the caller's
/// signature is recorded with the fingerprint of what they signed.
#[update(name = "signRequest")]
fn sign_request(id: Nat, link: LinkAuth, base_version: Nat, signed_hash: Vec<u8>) -> Res<Attestation, RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let t = now();
        if caller == Principal::anonymous() {
            return Err(RequestError::SignInRequired);
        }
        if !valid_hash(&signed_hash) {
            return Err(invalid("signedHash must be a 32-byte SHA-256 digest"));
        }
        let (mut r, i) = writable(caller, u(&id), &link, t, Act::Sign)?;
        if is_signed(&r.slots[i]) {
            save(&r);
            return Err(RequestError::AlreadySigned);
        }
        if !turn_of(&r, i) {
            save(&r);
            return Err(RequestError::NotYourTurn);
        }
        let stale = RequestError::StaleVersion { current: nat(r.version) };
        if u(&base_version) != r.version {
            save(&r);
            return Err(stale);
        }
        let st = match r.slots[i].staged.clone() {
            None => {
                save(&r);
                return Err(RequestError::Incomplete { missing: nat(1) });
            }
            Some(st) => st,
        };
        if st.base_version != r.version {
            save(&r);
            return Err(stale);
        }
        let m = st.received.iter().filter(|x| !**x).count() as u64;
        if m > 0 {
            save(&r);
            return Err(RequestError::Incomplete { missing: nat(m) });
        }
        // The upload becomes the current version; the old one is deleted.
        let before = r.current_hash.clone();
        delete_chunks(r.id, r.gen);
        r.slots[i].staged = None;
        r.gen = st.gen;
        r.chunk_count = st.received.len() as u32;
        r.size = st.bytes;
        r.version += 1;
        r.current_hash = signed_hash.clone();
        r.slots[i].state = SlotState::Signed { at: t, by: caller, hash: signed_hash.clone() };
        log_event(&mut r, t, EventKind::Signed, Some(i as u32), Some(caller), Some(signed_hash.clone()));
        // Others who uploaded against the old version must redo it.
        drop_staged(&mut r);
        if r.slots.iter().all(is_signed) {
            r.status = ReqStatus::Completed;
            log_event(&mut r, t, EventKind::Completed, None, None, Some(signed_hash.clone()));
        }
        save(&r);
        Ok(append_attestation(caller, signed_hash, Some(before), t))
    })();
    meter("signRequest");
    res.into()
}

/// The signer refuses to sign. The request stops; the sender can send a new one.
#[update(name = "declineRequest")]
fn decline_request(id: Nat, link: LinkAuth) -> Res<(), RequestError> {
    let res = (|| {
        let caller = msg_caller();
        let t = now();
        if caller == Principal::anonymous() {
            return Err(RequestError::SignInRequired);
        }
        let (mut r, i) = writable(caller, u(&id), &link, t, Act::Sign)?;
        if is_signed(&r.slots[i]) {
            save(&r);
            return Err(RequestError::AlreadySigned);
        }
        r.slots[i].state = SlotState::Declined { at: t };
        r.status = ReqStatus::Declined;
        drop_staged(&mut r);
        log_event(&mut r, t, EventKind::Declined, Some(i as u32), Some(caller), None);
        save(&r);
        Ok(())
    })();
    meter("declineRequest");
    res.into()
}
