//! Seals a finished PDF with a detached CMS signature (`adbe.pkcs7.detached`), so PDF readers
//! such as Adobe Acrobat Reader can tell whether the file was changed after it was sealed.
//!
//! The browser adds an empty signature dictionary with pdf-lib: a `/ByteRange` with room for
//! four numbers and a `/Contents <000…>` placeholder. [`seal`] fills in the byte range, hashes
//! everything outside the placeholder with SHA-256, makes a one-time P-256 key and a
//! self-issued certificate that names the request, signs, and writes the CMS into the
//! placeholder. The key is thrown away afterwards.
//!
//! Trust: the certificate is self-issued, not from a certificate authority on Adobe's trust
//! list. Readers therefore show "the document has not been modified since it was signed",
//! while the signer's identity shows as unknown. Who signed, and when, is proven by the
//! audit trail and the document hash recorded on the Internet Computer.
//!
//! In the browser it runs as plain WebAssembly with no JavaScript glue: see [`ffi`].

use std::str::FromStr;
use std::time::Duration;

use cms::builder::{SignedDataBuilder, SignerInfoBuilder};
use cms::cert::{CertificateChoices, IssuerAndSerialNumber};
use cms::signed_data::{EncapsulatedContentInfo, SignerIdentifier};
use der::asn1::{SetOfVec, UtcTime};
use der::{Decode, Encode};
use p256::ecdsa::{DerSignature, SigningKey};
use sha2::{Digest, Sha256};
use spki::{AlgorithmIdentifierOwned, EncodePublicKey, SubjectPublicKeyInfoOwned};
use x509_cert::attr::{Attribute, AttributeValue};
use x509_cert::builder::{Builder, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::time::{Time, Validity};

const ID_DATA: der::oid::ObjectIdentifier = der::oid::ObjectIdentifier::new_unwrap("1.2.840.113549.1.7.1");
const ID_SHA256: der::oid::ObjectIdentifier = der::oid::ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.2.1");
const ID_SIGNING_TIME: der::oid::ObjectIdentifier = der::oid::ObjectIdentifier::new_unwrap("1.2.840.113549.1.9.5");
/// Ten years, the life of the seal certificate.
const CERT_LIFE: u64 = 10 * 365 * 24 * 3600;

/// What goes into the seal certificate and signature.
pub struct SealInfo<'a> {
    /// 32 random bytes from the browser; the one-time key is derived from them.
    pub seed: [u8; 32],
    /// Seconds since 1970 (the browser's clock).
    pub unix_time: u64,
    /// Certificate common name, e.g. "Self e-Signature request 12".
    pub common_name: &'a str,
    /// Certificate organization, e.g. the canister that holds the audit trail.
    pub organization: &'a str,
}

/// Where the placeholders are in the file.
#[derive(Debug, PartialEq)]
pub struct Placeholder {
    /// Byte offsets of the text inside `/ByteRange [ … ]`.
    pub byte_range: (usize, usize),
    /// Byte offsets of `<…>` in `/Contents <…>`, brackets included.
    pub contents: (usize, usize),
}

fn rfind(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).rposition(|w| w == needle)
}

/// Finds the last signature placeholder in the file.
pub fn find_placeholder(pdf: &[u8]) -> Result<Placeholder, &'static str> {
    let br = rfind(pdf, b"/ByteRange").ok_or("no /ByteRange placeholder")?;
    let open = br + pdf[br..].iter().position(|&b| b == b'[').ok_or("bad /ByteRange")? + 1;
    let close = open + pdf[open..].iter().position(|&b| b == b']').ok_or("bad /ByteRange")?;
    // The placeholder is a long run of zeros; look for it from the /ByteRange's dictionary on.
    let dict_start = rfind(&pdf[..br], b"<<").unwrap_or(0);
    let zeros = [b'0'; 64];
    let mut needle = vec![b'<'];
    needle.extend_from_slice(&zeros);
    let lt = dict_start + pdf[dict_start..].windows(needle.len()).position(|w| w == needle).ok_or("no /Contents placeholder")?;
    let gt = lt + pdf[lt..].iter().position(|&b| b == b'>').ok_or("bad /Contents")?;
    Ok(Placeholder { byte_range: (open, close), contents: (lt, gt + 1) })
}

fn clean(s: &str) -> String {
    let out: String = s.chars().map(|c| if ",+=\\\"<>;#".contains(c) || c.is_control() { ' ' } else { c }).collect();
    let out = out.trim().chars().take(64).collect::<String>();
    if out.is_empty() { "Self e-Signature".into() } else { out }
}

fn utc(unix: u64) -> Result<UtcTime, &'static str> {
    UtcTime::from_unix_duration(Duration::from_secs(unix)).map_err(|_| "time out of range")
}

/// Builds the self-issued seal certificate and the detached CMS over `digest`.
pub fn sign_digest(digest: &[u8; 32], info: &SealInfo) -> Result<Vec<u8>, &'static str> {
    // A valid P-256 scalar from the seed (retry with a counter in the near-impossible case it isn't).
    let mut key = None;
    for i in 0u8..=255 {
        let k = Sha256::new().chain_update(b"self-esign/seal-key/v1").chain_update(info.seed).chain_update([i]).finalize();
        if let Ok(sk) = SigningKey::from_bytes(&k) {
            key = Some(sk);
            break;
        }
    }
    let key = key.ok_or("key")?;
    let spki = SubjectPublicKeyInfoOwned::from_der(&key.verifying_key().to_public_key_der().map_err(|_| "spki")?.into_vec()).map_err(|_| "spki")?;

    let name = Name::from_str(&format!("CN={},O={}", clean(info.common_name), clean(info.organization))).map_err(|_| "name")?;
    let mut serial = Sha256::digest([&info.seed[..], b"serial"].concat())[..16].to_vec();
    serial[0] &= 0x7f; // positive
    serial[0] |= 0x01; // no leading zero byte
    let serial = SerialNumber::new(&serial).map_err(|_| "serial")?;
    let validity = Validity {
        not_before: Time::UtcTime(utc(info.unix_time.saturating_sub(300))?),
        not_after: Time::UtcTime(utc(info.unix_time + CERT_LIFE)?),
    };
    let cert = CertificateBuilder::new(Profile::Root, serial.clone(), validity, name.clone(), spki, &key)
        .map_err(|_| "certificate")?
        .build::<DerSignature>()
        .map_err(|_| "certificate signature")?;

    let content = EncapsulatedContentInfo { econtent_type: ID_DATA, econtent: None };
    let sha256 = AlgorithmIdentifierOwned { oid: ID_SHA256, parameters: None };
    let sid = SignerIdentifier::IssuerAndSerialNumber(IssuerAndSerialNumber { issuer: name, serial_number: serial });
    let mut signer = SignerInfoBuilder::new(&key, sid, sha256.clone(), &content, Some(digest)).map_err(|_| "signer")?;
    // content-type and message-digest are added by the builder.
    let mut values = SetOfVec::<AttributeValue>::new();
    values.insert(AttributeValue::from_der(&utc(info.unix_time)?.to_der().map_err(|_| "time")?).map_err(|_| "time")?).map_err(|_| "time")?;
    signer.add_signed_attribute(Attribute { oid: ID_SIGNING_TIME, values }).map_err(|_| "attr")?;

    let signed = SignedDataBuilder::new(&content)
        .add_digest_algorithm(sha256)
        .map_err(|_| "digest")?
        .add_certificate(CertificateChoices::Certificate(cert))
        .map_err(|_| "cert")?
        .add_signer_info::<SigningKey, DerSignature>(signer)
        .map_err(|_| "sign")?
        .build()
        .map_err(|_| "build")?;
    signed.to_der().map_err(|_| "encode")
}

/// Seals `pdf` in place: fills `/ByteRange` and `/Contents`. The length does not change.
pub fn seal(pdf: &mut [u8], info: &SealInfo) -> Result<(), &'static str> {
    let p = find_placeholder(pdf)?;
    let (a, b) = p.contents;
    let ranges = format!("0 {} {} {}", a, b, pdf.len() - b);
    let room = p.byte_range.1 - p.byte_range.0;
    if ranges.len() > room {
        return Err("/ByteRange placeholder too small");
    }
    let br = &mut pdf[p.byte_range.0..p.byte_range.1];
    br.fill(b' ');
    br[..ranges.len()].copy_from_slice(ranges.as_bytes());

    let digest: [u8; 32] = Sha256::new().chain_update(&pdf[..a]).chain_update(&pdf[b..]).finalize().into();
    let cms = sign_digest(&digest, info)?;
    let hex_room = b - a - 2;
    if cms.len() * 2 > hex_room {
        return Err("/Contents placeholder too small");
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let slot = &mut pdf[a + 1..b - 1];
    for (i, byte) in cms.iter().enumerate() {
        slot[2 * i] = HEX[(byte >> 4) as usize];
        slot[2 * i + 1] = HEX[(byte & 15) as usize];
    }
    Ok(())
}

// Nothing draws randomness; this only satisfies the link step on wasm32-unknown-unknown.
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
fn no_random(_: &mut [u8]) -> Result<(), getrandom::Error> {
    Err(getrandom::Error::UNSUPPORTED)
}
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
getrandom::register_custom_getrandom!(no_random);

/// Plain WebAssembly exports for the browser (no wasm-bindgen):
/// `alloc(n)` → pointer, `seal(pdf_ptr, pdf_len, params_ptr, params_len)` → 0 or an error
/// message length (read the message from `err_ptr()`), `dealloc(ptr, n)`.
/// Params: 32-byte seed, 8-byte little-endian unix time, then UTF-8 common name, a zero byte,
/// and UTF-8 organization. The PDF is sealed in place.
pub mod ffi {
    use super::*;
    use std::cell::RefCell;

    thread_local! { static ERR: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) }; }

    #[no_mangle]
    pub extern "C" fn alloc(n: usize) -> *mut u8 {
        let mut v = Vec::<u8>::with_capacity(n);
        let p = v.as_mut_ptr();
        std::mem::forget(v);
        p
    }

    /// # Safety
    /// `ptr` must come from `alloc(n)` with the same `n`.
    #[no_mangle]
    pub unsafe extern "C" fn dealloc(ptr: *mut u8, n: usize) {
        drop(Vec::from_raw_parts(ptr, 0, n));
    }

    #[no_mangle]
    pub extern "C" fn err_ptr() -> *const u8 {
        ERR.with(|e| e.borrow().as_ptr())
    }

    fn fail(msg: &str) -> usize {
        ERR.with(|e| *e.borrow_mut() = msg.as_bytes().to_vec());
        msg.len()
    }

    /// # Safety
    /// The pointers must point to `alloc`ed memory of the given lengths.
    #[no_mangle]
    pub unsafe extern "C" fn seal(pdf_ptr: *mut u8, pdf_len: usize, params_ptr: *const u8, params_len: usize) -> usize {
        let pdf = std::slice::from_raw_parts_mut(pdf_ptr, pdf_len);
        let params = std::slice::from_raw_parts(params_ptr, params_len);
        if params.len() < 40 {
            return fail("bad params");
        }
        let seed: [u8; 32] = params[..32].try_into().unwrap();
        let unix_time = u64::from_le_bytes(params[32..40].try_into().unwrap());
        let text = String::from_utf8_lossy(&params[40..]);
        let mut parts = text.splitn(2, '\0');
        let common_name = parts.next().unwrap_or("");
        let organization = parts.next().unwrap_or("");
        match super::seal(pdf, &SealInfo { seed, unix_time, common_name, organization }) {
            Ok(()) => 0,
            Err(e) => fail(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<u8> {
        let mut s = b"%PDF-1.7\n1 0 obj\n<< /Type /Sig /ByteRange [0 9999999999 9999999999 9999999999] /Contents <".to_vec();
        s.extend(std::iter::repeat(b'0').take(8192));
        s.extend_from_slice(b"> >>\nendobj\ntrailer\n%%EOF\n");
        s
    }

    #[test]
    fn seals_and_keeps_length() {
        let mut pdf = sample();
        let len = pdf.len();
        seal(&mut pdf, &SealInfo { seed: [7; 32], unix_time: 1_765_000_000, common_name: "Self e-Signature request 3", organization: "aaaaa-aa" }).unwrap();
        assert_eq!(pdf.len(), len);
        let text = String::from_utf8_lossy(&pdf);
        assert!(text.contains("/ByteRange [0 "));
        assert!(!text.contains("9999999999"));
        // The CMS starts with a SEQUENCE.
        let p = find_placeholder(&sample()).unwrap();
        assert_eq!(&pdf[p.contents.0 + 1..p.contents.0 + 3], b"30");
    }

    #[test]
    fn deterministic_for_same_seed() {
        let info = SealInfo { seed: [1; 32], unix_time: 1_765_000_000, common_name: "a,b=c", organization: "x" };
        assert_eq!(sign_digest(&[0; 32], &info).unwrap(), sign_digest(&[0; 32], &info).unwrap());
    }
}
