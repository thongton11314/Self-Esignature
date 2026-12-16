//! Email invites. The Internet Computer cannot send email itself, so the canister makes an
//! HTTPS outcall to an outside email service: Resend's API, or any webhook that takes
//! `{to, subject, text, idempotencyKey}` and sends the mail.
//!
//! Privacy rules, enforced here and not only in the browser:
//! * Only links protected with an access code can be emailed, and every signing link in the
//!   text must end in `/~` (no document key). The code itself is not sent: the sender passes
//!   it on another way. The email service therefore never sees anything that opens the file.
//! * The address is not stored. The audit trail only records "invite emailed".
//! * One outcall from a single node (non-replicated), with an idempotency key, so a person
//!   gets one email, not one per node.
//!
//! The API key is stored in the canister, readable by no method. Use a send-only key.
use crate::store::*;
use crate::types::*;
use crate::{is_community, meter, nat, now, owner, DAY_NS};
use candid::{CandidType, Nat, Principal};
use ic_cdk::api::{canister_self, is_controller, msg_caller};
use ic_cdk::{query, update};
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

/// Every signing link in the text must carry no document key (end in `/~`).
pub fn links_are_keyless(text: &str) -> bool {
    text.match_indices("#sign/").all(|(i, _)| {
        let rest = &text[i..];
        let end = rest.find(|c: char| c.is_whitespace() || c == '"' || c == '<' || c == '>').unwrap_or(rest.len());
        rest[..end].ends_with("/~")
    })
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
    }
    MAILER.with(|m| m.borrow_mut().set(MailerCell(cfg)));
    Ok(())
}

/// Whether email invites are set up here (the key is never returned).
#[query]
fn mailer() -> Option<MailerInfo> {
    MAILER.with(|m| m.borrow().get().0.clone()).map(|c| MailerInfo { kind: c.kind, url: c.url, from: c.from })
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
    if !links_are_keyless(&invite.text) {
        return Err(invalid("only links protected with an access code can be emailed"));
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
    let sent = s.invites.unwrap_or(0);
    if sent >= INVITES_PER_LINK {
        return Err(RequestError::RateLimited { retry_after_seconds: nat(0) });
    }
    take_daily(caller)?;
    s.invites = Some(sent + 1);
    REQUESTS.with(|m| m.borrow_mut().insert(id, r));

    let key = format!("invite-{}-{}-{}-{}", canister_self().to_text(), id, slot, sent + 1);
    let to = invite.to.trim();
    let body = match cfg.kind {
        MailerKind::Resend => format!(
            "{{\"from\":{},\"to\":[{}],\"subject\":{},\"text\":{}}}",
            json_str(&cfg.from),
            json_str(to),
            json_str(&invite.subject),
            json_str(&invite.text)
        ),
        MailerKind::Webhook => format!(
            "{{\"from\":{},\"to\":{},\"subject\":{},\"text\":{},\"idempotencyKey\":{}}}",
            json_str(&cfg.from),
            json_str(to),
            json_str(&invite.subject),
            json_str(&invite.text),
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
    let res = ic_cdk::call::Call::unbounded_wait(Principal::management_canister(), "http_request")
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

    #[test]
    fn keyless_links_only() {
        assert!(links_are_keyless("Sign here: https://x.app/#sign/aaa/1/0/sec/~ thanks"));
        assert!(!links_are_keyless("Sign here: https://x.app/#sign/aaa/1/0/sec/KEYKEY thanks"));
        assert!(!links_are_keyless("a https://x/#sign/a/1/0/s/~ b https://x/#sign/a/1/1/s/K"));
        assert!(links_are_keyless("no links at all"));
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
