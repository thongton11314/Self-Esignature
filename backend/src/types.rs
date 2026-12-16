//! Candid types of the public interface (backend/signatures.did).
//! Field and variant names are camelCase on the wire, as the app expects.
use candid::{CandidType, Int, Nat, Principal};
use serde::Deserialize;

/// `variant { ok : T; err : E }`, the shape the app expects (Rust's own
/// `Result` would be `Ok`/`Err`).
#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum Res<T, E> {
    #[serde(rename = "ok")]
    Ok(T),
    #[serde(rename = "err")]
    Err(E),
}

impl<T, E> From<Result<T, E>> for Res<T, E> {
    fn from(r: Result<T, E>) -> Self {
        match r {
            Ok(v) => Res::Ok(v),
            Err(e) => Res::Err(e),
        }
    }
}

// ------------------------------------------------------------ signatures

/// "This Internet Identity signed this file at this time."
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Attestation {
    pub id: Nat,
    pub signer: Principal,
    #[serde(rename = "documentHash")]
    pub document_hash: Vec<u8>,
    #[serde(rename = "originalHash")]
    pub original_hash: Option<Vec<u8>>,
    pub timestamp: Int,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum AttestError {
    #[serde(rename = "anonymousCaller")]
    AnonymousCaller,
    #[serde(rename = "notOwner")]
    NotOwner,
    #[serde(rename = "invalidHash")]
    InvalidHash(String),
    #[serde(rename = "rateLimited")]
    RateLimited {
        #[serde(rename = "retryAfterSeconds")]
        retry_after_seconds: Nat,
    },
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Stats {
    pub total: Nat,
    pub signers: Nat,
}

#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageKind {
    #[serde(rename = "signature")]
    Signature,
    #[serde(rename = "initials")]
    Initials,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Image {
    pub data: Vec<u8>,
    pub mime: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: Int,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct NewImage {
    pub data: Vec<u8>,
    pub mime: String,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Info {
    pub owner: Option<Principal>,
    pub total: Nat,
    pub signers: Nat,
    #[serde(rename = "hasSignature")]
    pub has_signature: bool,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum ProfileError {
    #[serde(rename = "notOwner")]
    NotOwner,
    #[serde(rename = "tooLarge")]
    TooLarge {
        #[serde(rename = "maxBytes")]
        max_bytes: Nat,
    },
    #[serde(rename = "badMime")]
    BadMime,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum ClaimError {
    #[serde(rename = "alreadyOwned")]
    AlreadyOwned(Principal),
    #[serde(rename = "notController")]
    NotController,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum RegisterError {
    #[serde(rename = "anonymousCaller")]
    AnonymousCaller,
    #[serde(rename = "notYourSpace")]
    NotYourSpace,
    #[serde(rename = "unreachable")]
    Unreachable(String),
}

// -------------------------------------------------- send for signature

/// What a signing link proves: "I hold the secret for signer slot N".
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct LinkAuth {
    pub slot: Nat,
    pub secret: Vec<u8>,
}

/// An access code on a signing link. The canister keeps the document key
/// wrapped under a key derived from the link secret and the code, and hands it
/// out only to someone who proves they know the code (5 tries).
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct CodeLock {
    /// SHA-256 over the link secret and the code (domain-separated).
    pub verifier: Vec<u8>,
    /// The document key, AES-GCM encrypted under a key from the secret and the code.
    #[serde(rename = "wrappedKey")]
    pub wrapped_key: Vec<u8>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct NewSigner {
    pub order: Nat,
    #[serde(rename = "secretHash")]
    pub secret_hash: Vec<u8>,
    pub expected: Option<Principal>,
    /// Optional access code (see `CodeLock`).
    pub code: Option<CodeLock>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct NewRequest {
    #[serde(rename = "originalHash")]
    pub original_hash: Vec<u8>,
    pub size: Nat,
    #[serde(rename = "chunkCount")]
    pub chunk_count: Nat,
    pub meta: Vec<u8>,
    #[serde(rename = "expiresAt")]
    pub expires_at: Int,
    pub signers: Vec<NewSigner>,
}

#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    #[serde(rename = "draft")]
    Draft,
    #[serde(rename = "open")]
    Open,
    #[serde(rename = "completed")]
    Completed,
    #[serde(rename = "declined")]
    Declined,
    #[serde(rename = "revoked")]
    Revoked,
    #[serde(rename = "expired")]
    Expired,
}

#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotStateView {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "signed")]
    Signed,
    #[serde(rename = "declined")]
    Declined,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct SlotView {
    pub slot: Nat,
    pub order: Nat,
    pub state: SlotStateView,
    pub at: Option<Int>,
    pub by: Option<Principal>,
    pub hash: Option<Vec<u8>>,
    #[serde(rename = "boundTo")]
    pub bound_to: Option<Principal>,
    pub opened: bool,
    /// The link needs an access code.
    #[serde(rename = "hasCode")]
    pub has_code: bool,
    /// Too many wrong codes: the sender must make a new link.
    #[serde(rename = "codeLocked")]
    pub code_locked: bool,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RequestView {
    pub id: Nat,
    pub status: Status,
    #[serde(rename = "createdAt")]
    pub created_at: Int,
    #[serde(rename = "expiresAt")]
    pub expires_at: Int,
    #[serde(rename = "originalHash")]
    pub original_hash: Vec<u8>,
    #[serde(rename = "currentHash")]
    pub current_hash: Vec<u8>,
    pub version: Nat,
    pub size: Nat,
    #[serde(rename = "chunkCount")]
    pub chunk_count: Nat,
    #[serde(rename = "hasDocument")]
    pub has_document: bool,
    pub meta: Vec<u8>,
    pub signers: Vec<SlotView>,
    pub you: Option<Nat>,
    #[serde(rename = "yourTurn")]
    pub your_turn: bool,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RequestSummary {
    pub id: Nat,
    pub status: Status,
    #[serde(rename = "createdAt")]
    pub created_at: Int,
    #[serde(rename = "expiresAt")]
    pub expires_at: Int,
    pub signed: Nat,
    pub signers: Nat,
    pub meta: Vec<u8>,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum RequestError {
    #[serde(rename = "notOwner")]
    NotOwner,
    #[serde(rename = "notFound")]
    NotFound,
    #[serde(rename = "badLink")]
    BadLink,
    #[serde(rename = "expired")]
    Expired,
    #[serde(rename = "closed")]
    Closed,
    #[serde(rename = "notYourTurn")]
    NotYourTurn,
    #[serde(rename = "alreadySigned")]
    AlreadySigned,
    #[serde(rename = "wrongSigner")]
    WrongSigner,
    #[serde(rename = "signInRequired")]
    SignInRequired,
    #[serde(rename = "staleVersion")]
    StaleVersion { current: Nat },
    #[serde(rename = "incomplete")]
    Incomplete { missing: Nat },
    #[serde(rename = "tooLarge")]
    TooLarge {
        #[serde(rename = "maxBytes")]
        max_bytes: Nat,
    },
    #[serde(rename = "rateLimited")]
    RateLimited {
        #[serde(rename = "retryAfterSeconds")]
        retry_after_seconds: Nat,
    },
    #[serde(rename = "invalid")]
    Invalid(String),
    #[serde(rename = "wrongCode")]
    WrongCode {
        #[serde(rename = "attemptsLeft")]
        attempts_left: Nat,
    },
    #[serde(rename = "codeLocked")]
    CodeLocked,
    #[serde(rename = "mailFailed")]
    MailFailed(String),
}

#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventKind {
    #[serde(rename = "created")]
    Created,
    #[serde(rename = "sent")]
    Sent,
    #[serde(rename = "opened")]
    Opened,
    #[serde(rename = "viewed")]
    Viewed,
    #[serde(rename = "signed")]
    Signed,
    #[serde(rename = "declined")]
    Declined,
    #[serde(rename = "completed")]
    Completed,
    #[serde(rename = "revoked")]
    Revoked,
    #[serde(rename = "linkReplaced")]
    LinkReplaced,
    #[serde(rename = "extended")]
    Extended,
    #[serde(rename = "documentDeleted")]
    DocumentDeleted,
    #[serde(rename = "wrongCode")]
    WrongCode,
    #[serde(rename = "unlocked")]
    Unlocked,
    #[serde(rename = "invited")]
    Invited,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq)]
pub enum MailerKind {
    #[serde(rename = "resend")]
    Resend,
    #[serde(rename = "webhook")]
    Webhook,
}

/// An outside email service the canister calls to send invites.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct MailerConfig {
    pub kind: MailerKind,
    pub url: String,
    #[serde(rename = "apiKey")]
    pub api_key: String,
    pub from: String,
    /// The app's address (everything before `#` in a signing link). Emailed links must
    /// start with it. Required on the community canister.
    #[serde(rename = "appUrl")]
    pub app_url: Option<String>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct MailerInfo {
    pub kind: MailerKind,
    pub url: String,
    pub from: String,
    #[serde(rename = "appUrl")]
    pub app_url: Option<String>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Invite {
    pub to: String,
    pub subject: String,
    pub text: String,
}

/// One audit-trail entry, time-stamped by the Internet Computer.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Event {
    pub at: Int,
    pub kind: EventKind,
    pub slot: Option<Nat>,
    pub by: Option<Principal>,
    pub hash: Option<Vec<u8>>,
    pub version: Nat,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct CallCost {
    pub method: String,
    pub calls: Nat,
    #[serde(rename = "totalInstructions")]
    pub total_instructions: Nat,
    #[serde(rename = "maxInstructions")]
    pub max_instructions: Nat,
}

/// What one ID may still do for free today on the community canister.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct FreeQuota {
    /// False in a person's own space, where nothing is limited.
    pub community: bool,
    #[serde(rename = "signaturesLeft")]
    pub signatures_left: Nat,
    #[serde(rename = "requestsLeft")]
    pub requests_left: Nat,
    #[serde(rename = "resetsInSeconds")]
    pub resets_in_seconds: Nat,
}
