//! Direct messages are sealed by the native client. The NativeUi never picks
//! an encryption key or destination. Private material stays in the account's
//! DPAPI vault, except when the owner explicitly requests a recovery code.
use super::{protect, replace_file, Member, UNAVAILABLE};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use crypto_box::{aead::Aead, Nonce, PublicKey, SalsaBox, SecretKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

const BAD: &str = "invalid_request";
const STORAGE: &str = "chat_storage";
const LOCKED: &str = "recovery_required";
const KEY: &str = "key_conflict";
const INVALID: &str = "invalid_message";
const PROTOCOL: &str = "soundwave.dm.box.v2";
const CODE: &str = "SW2-";
const MAX_BOX: usize = 4500;
pub(super) type ResultOf<T> = Result<T, &'static str>;
type Reply = ResultOf<(u16, Value)>;

#[derive(Serialize, Deserialize)]
struct Vault {
    scope: String,
    secret: Zeroizing<[u8; 32]>,
    // Two PCs can see an empty remote identity at the same time. Only an
    // unconfirmed, unused candidate may be replaced by a verified recovery.
    #[serde(default)]
    pending: bool,
    peers: BTreeMap<String, String>,
}

pub(super) fn path(directory: &Path, member: &Member) -> PathBuf {
    directory.join(format!("direct-v2-{}.dat", member.namespace))
}

fn random<const N: usize>() -> ResultOf<[u8; N]> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| STORAGE)?;
    Ok(bytes)
}

fn decode_key(encoded: &str) -> Option<Zeroizing<[u8; 32]>> {
    let mut raw = Zeroizing::new([0u8; 32]);
    (encoded.len() == 43 && B64.decode_slice(encoded, raw.as_mut()).ok()? == 32).then_some(raw)
}

impl Vault {
    fn new(who: &Member, secret: Zeroizing<[u8; 32]>) -> Self {
        Self {
            scope: who.namespace.clone(),
            secret,
            pending: false,
            peers: BTreeMap::new(),
        }
    }

    fn load(file: &Path, who: &Member) -> ResultOf<Option<Self>> {
        match fs::metadata(file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(info) if info.is_file() && info.len() <= 4 * 1024 * 1024 => {}
            _ => return Err(STORAGE),
        }
        let bytes = fs::read(file).map_err(|_| STORAGE)?;
        let plain = protect(&bytes, false).map_err(|_| LOCKED)?;
        let vault: Self = serde_json::from_slice(&plain).map_err(|_| LOCKED)?;
        if vault.scope != who.namespace {
            return Err(LOCKED);
        }
        Ok(Some(vault))
    }

    fn save(&self, file: &Path) -> ResultOf<()> {
        let plain = Zeroizing::new(serde_json::to_vec(self).map_err(|_| STORAGE)?);
        if plain.len() > 3 * 1024 * 1024 {
            return Err(STORAGE);
        }
        let data = protect(&plain, true).map_err(|_| STORAGE)?;
        replace_file(file, &data).map_err(|_| STORAGE)
    }

    fn public(&self) -> String {
        B64.encode(SecretKey::from(*self.secret).public_key().as_bytes())
    }

    fn conversation(&self, me: &str, peer: &str, key: &str) -> ResultOf<Conversation> {
        if me == peer
            || peer.is_empty()
            || peer.len() > 128
            || self.peers.get(peer).is_some_and(|p| p != key)
        {
            return Err(KEY);
        }
        let public = decode_key(key).ok_or(KEY)?;
        let local = SecretKey::from(*self.secret);
        let remote = PublicKey::from(*public);
        // Reject non-contributory peer keys before handing them to NaCl.
        let secret = x25519_dalek::StaticSecret::from(*self.secret);
        let point = x25519_dalek::PublicKey::from(*public);
        if !secret.diffie_hellman(&point).was_contributory() || local.public_key() == remote {
            return Err(KEY);
        }
        Ok(Conversation {
            cipher: SalsaBox::new(&remote, &local),
        })
    }
}

struct Conversation {
    cipher: SalsaBox,
}

fn clean(text: &str) -> ResultOf<String> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.trim();
    if text.is_empty()
        || text.chars().count() > 1000
        || text.chars().any(|c| {
            (c.is_control() && c != '\n' && c != '\t')
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        || text.chars().all(|c| {
            c.is_whitespace()
                || matches!(
                    c,
                    '\u{200b}'..='\u{200f}' | '\u{feff}' | '\u{2060}' | '\u{ad}'
                )
        })
    {
        return Err(INVALID);
    }
    Ok(text.to_owned())
}

fn valid_op(op: &str) -> bool {
    op.len() == 32
        && op
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

impl Conversation {
    // The operation ID is for retry deduplication, not the box nonce. Never
    // reuse caller-supplied randomness. Bind both participants and direction
    // inside the authenticated plaintext, including on an outgoing echo.
    fn seal(&self, sender: &str, recipient: &str, op: &str, text: &str) -> ResultOf<String> {
        if !valid_op(op) {
            return Err(BAD);
        }
        let nonce = Nonce::from(random::<24>()?);
        let plain = Zeroizing::new(
            serde_json::to_vec(&(PROTOCOL, sender, recipient, op, text)).map_err(|_| INVALID)?,
        );
        let sealed = self
            .cipher
            .encrypt(&nonce, plain.as_slice())
            .map_err(|_| INVALID)?;
        let mut packet = Vec::with_capacity(24 + sealed.len());
        packet.extend_from_slice(&nonce);
        packet.extend_from_slice(&sealed);
        if packet.len() > MAX_BOX {
            return Err(INVALID);
        }
        Ok(B64.encode(packet))
    }

    fn open(&self, sender: &str, recipient: &str, op: &str, packet: &str) -> ResultOf<String> {
        if !valid_op(op) || packet.len() > 6000 {
            return Err(INVALID);
        }
        let data = B64.decode(packet).map_err(|_| INVALID)?;
        if !(41..=MAX_BOX).contains(&data.len()) {
            return Err(INVALID);
        }
        let (prefix, body) = data.split_at(24);
        let nonce = Nonce::from(<[u8; 24]>::try_from(prefix).map_err(|_| INVALID)?);
        let plain = Zeroizing::new(self.cipher.decrypt(&nonce, body).map_err(|_| INVALID)?);
        let (version, from, to, id, text): (&str, &str, &str, &str, String) =
            serde_json::from_slice(&plain).map_err(|_| INVALID)?;
        if (version, from, to, id) != (PROTOCOL, sender, recipient, op) {
            return Err(INVALID);
        }
        clean(&text)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Compose {
    peer: String,
    nonce: String,
    text: Zeroizing<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Recovery {
    code: Zeroizing<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proof {
    password: Zeroizing<String>,
}

fn is_ok(status: u16) -> bool {
    (200..300).contains(&status)
}

fn owner_key<'a>(reply: &'a Value, who: &Member) -> ResultOf<Option<&'a str>> {
    if reply["owner"] != who.id {
        return Err("account_changed");
    }
    match reply.get("key") {
        Some(Value::Null) => Ok(None),
        Some(Value::String(v)) if decode_key(v).is_some() => Ok(Some(v)),
        _ => Err(UNAVAILABLE),
    }
}

fn confirm(reply: &Value, who: &Member, vault: &Vault) -> ResultOf<()> {
    if owner_key(reply, who)? != Some(&vault.public()) {
        return Err(LOCKED);
    }
    Ok(())
}

fn setup(who: &Member, file: &Path, mut request: impl FnMut(&str, &[u8]) -> Reply) -> Reply {
    let stored = Vault::load(file, who)?;
    if stored.is_none() {
        // Do not publish an unrelated key on a second computer.
        let (status, data) = request("direct/identity", br#"{"key":null}"#)?;
        if !is_ok(status) {
            return Ok((status, data));
        }
        if owner_key(&data, who)?.is_some() {
            return Err(LOCKED);
        }
    }
    let mut vault = if let Some(v) = stored {
        v
    } else {
        let mut v = Vault::new(who, Zeroizing::new(random()?));
        // No publication until the protected local copy is durable.
        v.pending = true;
        v.save(file)?;
        v
    };
    let input = json!({"key":vault.public()});
    let (status, data) = request("direct/identity", input.to_string().as_bytes())?;
    if !is_ok(status) {
        return Ok((status, data));
    }
    confirm(&data, who, &vault)?;
    if vault.pending {
        vault.pending = false;
        vault.save(file)?;
    }
    Ok((200, json!({"ready":true})))
}

fn restore(
    who: &Member,
    file: &Path,
    body: &[u8],
    mut request: impl FnMut(&str, &[u8]) -> Reply,
) -> Reply {
    let input: Recovery = serde_json::from_slice(body).map_err(|_| BAD)?;
    let seed = input
        .code
        .trim()
        .strip_prefix(CODE)
        .and_then(decode_key)
        .ok_or("invalid_recovery")?;
    let mut restored = Vault::new(who, seed);
    // No user-entered recovery material crosses the network.
    let (status, reply) = request("direct/identity", br#"{"key":null}"#)?;
    if !is_ok(status) {
        return Ok((status, reply));
    }
    if owner_key(&reply, who)? != Some(&restored.public()) {
        return Err("invalid_recovery");
    }
    match Vault::load(file, who) {
        Ok(Some(previous)) => {
            if previous.public() != restored.public()
                && (!previous.pending || !previous.peers.is_empty())
            {
                return Err(KEY);
            }
            restored.peers = previous.peers;
        }
        Ok(None) | Err(LOCKED) => {}
        Err(e) => return Err(e),
    }
    restored.save(file)?;
    Ok((200, json!({"ready":true})))
}

fn send(
    vault: &Vault,
    who: &Member,
    body: &[u8],
    mut request: impl FnMut(&str, &[u8]) -> Reply,
) -> Reply {
    let Compose { peer, nonce, text } = serde_json::from_slice(body).map_err(|_| BAD)?;
    let key = vault.peers.get(&peer).ok_or("peer_update_required")?;
    let conversation = vault.conversation(&who.id, &peer, key)?;
    let text = Zeroizing::new(clean(&text)?);
    let packet = conversation.seal(&who.id, &peer, &nonce, &text)?;
    let input = json!({"peer":peer, "nonce":nonce, "sealed":packet, "senderKey":vault.public(), "recipientKey":key});
    let (status, reply) = request("direct/secure", input.to_string().as_bytes())?;
    if !is_ok(status) {
        return Ok((status, reply));
    }
    let echo = &reply["message"];
    let saved = echo["sealed"].as_str().ok_or(INVALID)?;
    if echo["mine"] != true
        || echo["nonce"] != nonce
        || !echo["id"].is_u64()
        || conversation.open(&who.id, &peer, &nonce, saved)? != *text
    {
        return Err("message_changed");
    }
    Ok((status, json!({"sent":true,"id":echo["id"]})))
}

fn render(
    row: &mut Value,
    me: &str,
    peer: &str,
    conversation: Option<&Conversation>,
    preview: bool,
) -> ResultOf<()> {
    let mine = row["mine"].as_bool().ok_or(UNAVAILABLE)?;
    let (sender, recipient) = if mine { (me, peer) } else { (peer, me) };
    let (mut text, protection) = if row.get("sealed").is_some() {
        let opened = conversation.and_then(|chat| {
            chat.open(
                sender,
                recipient,
                row["nonce"].as_str()?,
                row["sealed"].as_str()?,
            )
            .ok()
        });
        match opened {
            Some(text) => (text, "encrypted"),
            None => ("Не удалось проверить сообщение.".to_owned(), "invalid"),
        }
    } else {
        // Never take a security label or the displayed text of an encrypted
        // message from the server. v1 rows are explicitly marked as legacy.
        (
            row["text"].as_str().ok_or(UNAVAILABLE)?.to_owned(),
            "legacy",
        )
    };
    if preview {
        text = text
            .chars()
            .map(|c| if c.is_whitespace() { ' ' } else { c })
            .take(100)
            .collect();
    }
    *row = json!({"id":row["id"],"at":row["at"],"mine":mine,"text":text,"protection":protection});
    Ok(())
}

fn read(
    mut vault: Vault,
    who: &Member,
    file: &Path,
    history: bool,
    input: &[u8],
    mut result: Value,
) -> Reply {
    confirm(&result, who, &vault)?;
    let me = &who.id;
    let mut changed = false;
    let dialogs = if history {
        let target: Value = serde_json::from_slice(input).map_err(|_| BAD)?;
        if result["peer"]["id"] != target["peer"] {
            return Err(KEY);
        }
        std::slice::from_mut(&mut result)
    } else {
        result["dialogs"]
            .as_array_mut()
            .ok_or(UNAVAILABLE)?
            .as_mut_slice()
    };
    if dialogs.len() > 24 {
        return Err(UNAVAILABLE);
    }
    for dialog in dialogs {
        let peer = dialog["peer"]["id"].as_str().ok_or(UNAVAILABLE)?.to_owned();
        let key = dialog
            .as_object_mut()
            .ok_or(UNAVAILABLE)?
            .remove("peerKey")
            .ok_or(UNAVAILABLE)?;
        let pinned = vault.peers.get(&peer);
        let conversation = key
            .as_str()
            .and_then(|k| vault.conversation(me, &peer, k).ok());
        let state = if conversation.is_some() {
            "encrypted"
        } else if key.is_null() && pinned.is_none() {
            "pending"
        } else {
            "changed"
        };
        dialog["peer"]["protection"] = json!(state);
        // Older peers may still include a display-only verification code.
        if let Some(profile) = dialog["peer"].as_object_mut() {
            profile.remove("fingerprint");
        }
        if history {
            let rows = dialog["messages"].as_array_mut().ok_or(UNAVAILABLE)?;
            if rows.len() > 24 {
                return Err(UNAVAILABLE);
            }
            for row in rows {
                render(row, me, &peer, conversation.as_ref(), false)?;
            }
        } else {
            render(&mut dialog["last"], me, &peer, conversation.as_ref(), true)?;
        }
        if pinned.is_none()
            && conversation.is_some()
            && (history || dialog["last"]["protection"] == "encrypted")
        {
            vault
                .peers
                .insert(peer, key.as_str().ok_or(KEY)?.to_owned());
            changed = true;
        }
    }
    if changed {
        vault.save(file)?;
    }
    let obj = result.as_object_mut().ok_or(UNAVAILABLE)?;
    obj.remove("owner");
    obj.remove("key");
    Ok((200, result))
}

pub(super) fn local(route: &str) -> bool {
    matches!(
        route,
        "direct/setup"
            | "direct/export"
            | "direct/restore"
            | "direct/send"
            | "direct/recipient"
            | "direct/history"
            | "direct/inbox"
    )
}

pub(super) fn dispatch(
    directory: &Path,
    who: &Member,
    route: &str,
    body: &[u8],
    mut request: impl FnMut(&str, &[u8]) -> Reply,
) -> Reply {
    let file = path(directory, who);
    if route == "direct/setup" {
        return setup(who, &file, request);
    }
    if route == "direct/restore" {
        return restore(who, &file, body, request);
    }
    let vault = Vault::load(&file, who)?.ok_or(LOCKED)?;
    match route {
        "direct/export" => {
            let input: Proof = serde_json::from_slice(body).map_err(|_| BAD)?;
            if input.password.trim().starts_with(CODE) && input.password.trim().len() == 47 {
                return Err("invalid_credentials");
            }
            let (status, reply) = request("direct/prove", body)?;
            if !is_ok(status) {
                return Ok((status, reply));
            }
            confirm(&reply, who, &vault)?;
            let mut code = String::from(CODE);
            B64.encode_string(&vault.secret[..], &mut code);
            Ok((200, json!({"code":code})))
        }
        "direct/send" => send(&vault, who, body, request),
        "direct/inbox" | "direct/history" | "direct/recipient" => {
            let (status, data) = request(route, body)?;
            if !is_ok(status) {
                return Ok((status, data));
            }
            read(vault, who, &file, route != "direct/inbox", body, data)
        }
        _ => Err(BAD),
    }
}

#[cfg(test)]
mod tests;
