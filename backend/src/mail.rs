//! Email invites. The Internet Computer cannot send email itself, so the canister makes an
//! HTTPS outcall to an outside email service: Resend's API, or any webhook that takes
//! `{to, subject, text, idempotencyKey}` and sends the mail.
//!
//! Privacy rules, enforced here and not only in the browser:
//! * Only links protected with an access code can be emailed. The text must hold this
//!   signer's own link, checked here: it starts with the app's address set with the
//!   mailer, names this canister, request and slot, carries the slot's secret (its SHA-256
//!   must match) and ends in `/~` (no document key). Every other signing link is refused.
//!   The code itself is not sent: the sender passes it on another way. The email service
//!   therefore never sees anything that opens the file.
//! * On the free community canister the canister writes the email itself from a fixed
//!   template around that link, so nobody can use it to send their own text.
//! * The address is not stored. The audit trail only records "invite emailed".
//! * One outcall from a single node (non-replicated), with an idempotency key, so a person
//!   gets one email, not one per node.
//!
//! The API key is stored in the canister, readable by no method. Use a send-only key.
use crate::store::*;
use crate::types::*;
use crate::{is_community, meter, nat, now, owner, prune, take_global, until_tomorrow, Use, DAY_NS};
use candid::{CandidType, Nat, Principal};
use ic_cdk::api::{canister_self, is_controller, msg_caller};
use ic_cdk::{query, update};
use sha2::{Digest, Sha256};
use ic_management_canister_types::{HttpHeader, HttpMethod, HttpRequestArgs, HttpRequestResult, TransformArgs, TransformContext, TransformFunc};
use serde::Deserialize;
use std::cell::RefCell;
use std::collections::HashMap;

/// Emails per signer link, over the life of a request.
pub const INVITES_PER_LINK: u32 = 3;
/// Emails one ID may send per day through the community canister.
pub const FREE_INVITES_PER_DAY: u32 = 20;
const MAX_RESPONSE_BYTES: u64 = 2_048;

thread_local! {
    static DAILY: RefCell<HashMap<Principal, (u64, u32)>> = RefCell::new(HashMap::new());
}

type R<T> = Result<T, RequestError>;

fn invalid(m: &str) -> RequestError {
    RequestError::Invalid(m.into())
}

fn can_configure(caller: Principal) -> bool {
    caller != Principal::anonymous() && (is_controller(&caller) || owner() == Some(caller))
}

fn valid_url(u: &str) -> bool {
    u.len() <= 512
        && (u.starts_with("https://") || u.starts_with("http://localhost") || u.starts_with("http://127.0.0.1"))
        && !u.chars().any(|c| c.is_whitespace())
}

fn valid_address(a: &str) -> bool {
    let a = a.trim();
    let at = a.find('@');
    a.len() <= 254
        && at.is_some_and(|i| i > 0 && a[i + 1..].contains('.'))
        && !a.chars().any(|c| c.is_whitespace() || ",;<>\"()[]\\".contains(c))
}

fn is_delim(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']')
}

/// Every signing link in the text, whole (from its start to its end).
pub fn signing_links(text: &str) -> Vec<&str> {
    text.match_indices("#sign/")
        .map(|(i, _)| {
            let start = text[..i].rfind(is_delim).map_or(0, |p| p + text[..i][p..].chars().next().map_or(1, |c| c.len_utf8()));
            let end = i + text[i..].find(is_delim).unwrap_or(text.len() - i);
            &text[start..end]
        })
        .collect()
}

/// Base64url without padding, as the app writes link secrets.
pub fn from_b64url(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// What a keyless signing link must be: `<app>#sign/<canister>/<request>/<slot>/<secret>/~`.
pub struct LinkCheck<'a> {
    pub app_url: Option<&'a str>,
    pub canister: &'a str,
    pub id: u64,
    pub slot: usize,
    pub secret_hash: &'a [u8],
}

/// True when `link` is exactly this signer's keyless link.
pub fn link_ok(link: &str, c: &LinkCheck) -> bool {
    let Some((app, frag)) = link.split_once('#') else { return false };
    if c.app_url.is_some_and(|u| u != app) || !(app.starts_with("https://") || app.starts_with("http://localhost") || app.starts_with("http://127.0.0.1")) {
        return false;
    }
    let p: Vec<&str> = frag.split('/').collect();
    if p.len() != 6 || p[0] != "sign" || p[1] != c.canister || p[2] != c.id.to_string() || p[3] != c.slot.to_string() || p[5] != "~" {
        return false;
    }
    match from_b64url(p[4]) {
        Some(secret) => Sha256::digest(&secret).as_slice() == c.secret_hash,
        None => false,
    }
}

/// The text's signing links: at least one, and all of them this signer's own keyless link.
/// Returns that link.
pub fn checked_link<'a>(text: &'a str, c: &LinkCheck) -> Option<&'a str> {
    let links = signing_links(text);
    if links.is_empty() || !links.iter().all(|l| link_ok(l, c)) {
        return None;
    }
    Some(links[0])
}

/// The community canister's fixed invite: nobody chooses the words.
pub fn community_invite(link: &str) -> (String, String) {
    (
        "A document to sign".into(),
        format!(
            "Hello,\n\nSomeone has sent you a document to sign with Self e-Signature. Open your signing link:\n\n{link}\n\n\
             You also need an access code, which the sender gives you another way, for example by phone or text.\n\n\
             If you did not expect this, you can ignore this email. Nobody can open the document without the code.\n"
        ),
    )
}

pub fn json_str(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

#[update(name = "setMailer")]
fn set_mailer(cfg: Option<MailerConfig>) -> Res<(), RequestError> {
    set_mailer_(cfg).into()
}

fn set_mailer_(cfg: Option<MailerConfig>) -> R<()> {
    if !can_configure(msg_caller()) {
        return Err(RequestError::NotOwner);
    }
    if let Some(c) = &cfg {
        if !valid_url(&c.url) {
            return Err(invalid("the service address must start with https://"));
        }
        if !valid_address(&c.from) && !c.from.contains('<') {
            return Err(invalid("the sender address is not valid"));
        }
        if c.from.len() > 200 || c.api_key.len() > 512 {
            return Err(invalid("too long"));
        }
        match &c.app_url {
            Some(u) if !valid_url(u) || u.contains('#') => return Err(invalid("the app address must start with https:// and hold no #")),
            None if is_community() => return Err(invalid("the community canister needs the app's address, so emailed links can be checked")),
            _ => {}
        }
    }
    MAILER.with(|m| m.borrow_mut().set(MailerCell(cfg)));
    Ok(())
}

/// Whether email invites are set up here (the key is never returned).
#[query]
fn mailer() -> Option<MailerInfo> {
    MAILER.with(|m| m.borrow().get().0.clone()).map(|c| MailerInfo { kind: c.kind, url: c.url, from: c.from, app_url: c.app_url })
}

/// Strips everything nodes could disagree on; only used if the outcall runs replicated.
#[query(hidden = true)]
fn mail_transform(args: TransformArgs) -> HttpRequestResult {
    HttpRequestResult { status: args.response.status, headers: vec![], body: args.response.body.into_iter().take(200).collect() }
}

fn take_daily(who: Principal) -> R<()> {
    if !is_community() {
        return Ok(());
    }
    let t = now();
    let day = t / DAY_NS;
    DAILY.with(|d| {
        let mut d = d.borrow_mut();
        prune(&mut d, |_, e| e.0 == day);
        let e = d.entry(who).or_insert((day, 0));
        if e.0 != day {
            *e = (day, 0);
        }
        if e.1 >= FREE_INVITES_PER_DAY {
            return Err(RequestError::RateLimited { retry_after_seconds: nat(((day + 1) * DAY_NS - t) / 1_000_000_000 + 1) });
        }
        e.1 += 1;
        Ok(())
    })
}

/// Emails a signer their (keyless) link. Only the request's sender can do this.
#[update(name = "sendInvite")]
async fn send_invite(id: Nat, slot: Nat, invite: Invite) -> Res<(), RequestError> {
    send_invite_(id, slot, invite).await.into()
}

async fn send_invite_(id: Nat, slot: Nat, invite: Invite) -> R<()> {
    let caller = msg_caller();
    let id: u64 = id.0.try_into().map_err(|_| RequestError::NotFound)?;
    let slot: usize = slot.0.try_into().map_err(|_| RequestError::NotFound)?;
    let cfg = MAILER.with(|m| m.borrow().get().0.clone()).ok_or_else(|| invalid("email is not set up here"))?;
    if !valid_address(&invite.to) {
        return Err(invalid("that email address is not valid"));
    }
    if invite.subject.is_empty() || invite.subject.len() > 200 || invite.text.len() > 4_000 {
        return Err(invalid("subject or text too long"));
    }

    // Check and reserve before the outcall; state may change while it runs.
    let mut r = REQUESTS.with(|m| m.borrow().get(&id)).ok_or(RequestError::NotFound)?;
    if r.owner != caller {
        return Err(RequestError::NotOwner);
    }
    if r.status != ReqStatus::Open || now() > r.expires_at {
        return Err(RequestError::Closed);
    }
    let s = r.slots.get_mut(slot).ok_or(RequestError::NotFound)?;
    if s.code.is_none() {
        return Err(invalid("only links protected with an access code can be emailed"));
    }
    if s.state != SlotState::Pending {
        return Err(RequestError::AlreadySigned);
    }
    let me = canister_self().to_text();
    let check = LinkCheck { app_url: cfg.app_url.as_deref(), canister: &me, id, slot, secret_hash: &s.secret_hash };
    let Some(link) = checked_link(&invite.text, &check) else {
        return Err(invalid("the text must hold this signer's own link, protected with an access code"));
    };
    let (subject, text) = if is_community() { community_invite(link) } else { (invite.subject.clone(), invite.text.clone()) };
    let sent = s.invites.unwrap_or(0);
    if sent >= INVITES_PER_LINK {
        return Err(RequestError::RateLimited { retry_after_seconds: nat(0) });
    }
    take_daily(caller)?;
    if !take_global(Use::Invite) {
        return Err(RequestError::RateLimited { retry_after_seconds: nat(until_tomorrow()) });
    }
    s.invites = Some(sent + 1);
    REQUESTS.with(|m| m.borrow_mut().insert(id, r));

    let key = format!("invite-{}-{}-{}-{}", canister_self().to_text(), id, slot, sent + 1);
    let to = invite.to.trim();
    let body = match cfg.kind {
        MailerKind::Resend => format!(
            "{{\"from\":{},\"to\":[{}],\"subject\":{},\"text\":{}}}",
            json_str(&cfg.from),
            json_str(to),
            json_str(&subject),
            json_str(&text)
        ),
        MailerKind::Webhook => format!(
            "{{\"from\":{},\"to\":{},\"subject\":{},\"text\":{},\"idempotencyKey\":{}}}",
            json_str(&cfg.from),
            json_str(to),
            json_str(&subject),
            json_str(&text),
            json_str(&key)
        ),
    }
    .into_bytes();
    let headers = vec![
        HttpHeader { name: "Content-Type".into(), value: "application/json".into() },
        HttpHeader { name: "Authorization".into(), value: format!("Bearer {}", cfg.api_key) },
        HttpHeader { name: "Idempotency-Key".into(), value: key },
    ];
    let request_size = (cfg.url.len() + body.len() + headers.iter().map(|h| h.name.len() + h.value.len()).sum::<usize>()) as u64;
    let args = HttpRequestArgs {
        url: cfg.url.clone(),
        max_response_bytes: Some(MAX_RESPONSE_BYTES),
        method: HttpMethod::POST,
        headers,
        body: Some(body),
        transform: Some(TransformContext { function: TransformFunc::new(canister_self(), "mail_transform".into()), context: vec![] }),
        is_replicated: Some(false),
        pricing_version: None,
    };
    let cycles = ic_cdk::api::cost_http_request(request_size + 100, MAX_RESPONSE_BYTES);
    meter("sendInvite");
    // Bounded: a slow email service can't keep the canister from stopping or upgrading.
    let res = ic_cdk::call::Call::bounded_wait(Principal::management_canister(), "http_request")
        .with_arg(&args)
        .with_cycles(cycles)
        .await
        .map_err(|e| RequestError::MailFailed(format!("{e}")))
        .and_then(|r| r.candid::<HttpRequestResult>().map_err(|e| RequestError::MailFailed(format!("{e}"))));

    let ok = matches!(&res, Ok(r) if r.status >= 200u32 && r.status < 300u32);
    let mut r = REQUESTS.with(|m| m.borrow().get(&id)).ok_or(RequestError::NotFound)?;
    if ok {
        crate::requests::log_event(&mut r, now(), EventKind::Invited, Some(slot as u32), Some(caller), None);
    } else if let Some(s) = r.slots.get_mut(slot) {
        // Give the try back: nothing was sent.
        s.invites = Some(s.invites.unwrap_or(1).saturating_sub(1));
    }
    REQUESTS.with(|m| m.borrow_mut().insert(id, r));
    match res {
        Ok(resp) if ok => {
            let _ = resp;
            Ok(())
        }
        Ok(resp) => Err(RequestError::MailFailed(format!(
            "the email service answered {}: {}",
            resp.status,
            String::from_utf8_lossy(&resp.body).chars().take(160).collect::<String>()
        ))),
        Err(e) => Err(e),
    }
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct MailerCell(pub Option<MailerConfig>);

#[cfg(test)]
mod tests {
    use super::*;

    fn b64url(b: &[u8]) -> String {
        const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut s = String::new();
        for ch in b.chunks(3) {
            let n = ch.iter().enumerate().fold(0u32, |n, (i, &x)| n | (x as u32) << (16 - 8 * i));
            for i in 0..=ch.len() {
                s.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
            }
        }
        s
    }

    #[test]
    fn b64url_round_trip() {
        for n in 0..40u8 {
            let v: Vec<u8> = (0..n).map(|i| i.wrapping_mul(37).wrapping_add(n)).collect();
            assert_eq!(from_b64url(&b64url(&v)).unwrap(), v);
        }
        assert!(from_b64url("ab+c").is_none());
    }

    #[test]
    fn only_this_signers_keyless_link() {
        let secret = [9u8; 24];
        let hash = Sha256::digest(secret);
        let s = b64url(&secret);
        let c = LinkCheck { app_url: Some("https://x.app/"), canister: "aaa", id: 1, slot: 0, secret_hash: &hash };
        let good = format!("https://x.app/#sign/aaa/1/0/{s}/~");
        assert_eq!(checked_link(&format!("Sign here: {good} thanks"), &c), Some(good.as_str()));
        assert_eq!(checked_link(&format!("<a href=\"{good}\">sign</a>"), &c), Some(good.as_str()));
        // A key in the link, another slot, another request, a wrong secret, another site.
        assert!(checked_link(&format!("https://x.app/#sign/aaa/1/0/{s}/KEYKEY"), &c).is_none());
        assert!(checked_link(&format!("https://x.app/#sign/aaa/1/0/{s}/KEY/~"), &c).is_none());
        assert!(checked_link(&format!("https://x.app/#sign/aaa/1/1/{s}/~"), &c).is_none());
        assert!(checked_link(&format!("https://x.app/#sign/aaa/2/0/{s}/~"), &c).is_none());
        assert!(checked_link("https://x.app/#sign/aaa/1/0/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/~", &c).is_none());
        assert!(checked_link(&format!("https://evil.example/#sign/aaa/1/0/{s}/~"), &c).is_none());
        // Every link must pass, and there must be one.
        assert!(checked_link(&format!("{good} and https://x.app/#sign/aaa/1/0/{s}/K"), &c).is_none());
        assert!(checked_link("Click https://evil.example to win", &c).is_none());
    }

    #[test]
    fn community_template_holds_only_the_link() {
        let (subject, text) = community_invite("https://x.app/#sign/aaa/1/0/s/~");
        assert_eq!(subject, "A document to sign");
        assert!(text.contains("https://x.app/#sign/aaa/1/0/s/~"));
    }

    #[test]
    fn json_escapes() {
        assert_eq!(json_str("a\"b\\c\nd\u{1}"), "\"a\\\"b\\\\c\\nd\\u0001\"");
    }

    #[test]
    fn addresses() {
        assert!(valid_address("anna@example.com"));
        assert!(!valid_address("anna@example.com, bob@example.com"));
        assert!(!valid_address("anna"));
    }
}
