use super::*;

const OP: &str = "0123456789abcdef0123456789abcdef";
const OTHER: &str = "123456789abcdef0123456789abcdef0";

fn account(id: &str) -> Member {
    Member::from_response("https://test.invalid", &mut json!({"id":id}), 1)
        .unwrap()
        .unwrap()
}

fn keys(who: &Member) -> Vault {
    Vault::new(who, Zeroizing::new(random().unwrap()))
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "soundwave-key-test-{}-{}",
            std::process::id(),
            B64.encode(random::<12>().unwrap())
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for entry in fs::read_dir(&self.0).unwrap().flatten() {
            if entry.file_type().unwrap().is_file() {
                let _ = fs::remove_file(entry.path());
            }
        }
        let _ = fs::remove_dir(&self.0);
    }
}

fn no_network(_: &str, _: &[u8]) -> Reply {
    panic!("Unexpected remote request");
}

#[test]
fn authenticated_messages_bind_both_accounts_direction_and_operation() {
    let a = keys(&account("alice"));
    let b = keys(&account("bob"));
    let ax = a.conversation("alice", "bob", &b.public()).unwrap();
    let bx = b.conversation("bob", "alice", &a.public()).unwrap();
    let text = "Откроем комнату?\n🎧";
    let encrypted = ax.seal("alice", "bob", OP, text).unwrap();
    assert_eq!(bx.open("alice", "bob", OP, &encrypted).unwrap(), text);
    let retried = ax.seal("alice", "bob", OP, text).unwrap();
    assert_ne!(&encrypted[..32], &retried[..32]);
    assert_eq!(bx.open("alice", "bob", OP, &retried).unwrap(), text);
    for (from, to, op) in [
        ("bob", "alice", OP),
        ("carol", "bob", OP),
        ("alice", "carol", OP),
        ("alice", "bob", OTHER),
    ] {
        assert_eq!(bx.open(from, to, op, &encrypted).unwrap_err(), INVALID);
    }
    let mut broken = B64.decode(&encrypted).unwrap();
    *broken.last_mut().unwrap() ^= 1;
    assert_eq!(
        bx.open("alice", "bob", OP, &B64.encode(broken))
            .unwrap_err(),
        INVALID
    );
    assert_eq!(ax.seal("alice", "bob", "", text).unwrap_err(), BAD);
    for data in ["", "bad data", &"f".repeat(6001)] {
        assert_eq!(bx.open("alice", "bob", OP, data).unwrap_err(), INVALID);
    }
    assert!(a.conversation("alice", "alice", &b.public()).is_err());
    assert!(a.conversation("alice", "bob", &a.public()).is_err());
    assert!(a
        .conversation("alice", "bob", &B64.encode([0u8; 32]))
        .is_err());
}

#[test]
fn first_use_persists_peer_and_changed_key_or_invalid_packet_cannot_be_trusted() {
    let dir = Scratch::new();
    let who = account("alice");
    let file = path(&dir.0, &who);
    let a = keys(&who);
    let b = keys(&account("bob"));
    let peer = b.public();
    let cipher = b.conversation("bob", "alice", &a.public()).unwrap();
    let msg = cipher.seal("bob", "alice", OP, "Привет").unwrap();
    let query = br#"{"peer":"bob","before":0,"after":0}"#;
    let history = json!({
        "owner":"alice","key":a.public(),"peer":{"id":"bob","fingerprint":"obsolete"},"peerKey":peer,
        "messages":[
            {"id":1,"mine":false,"text":"старое","protection":"encrypted"},
            {"id":2,"mine":false,"nonce":OP,"sealed":msg,"text":"не брать"},
            {"id":3,"mine":false,"nonce":OTHER,"sealed":msg,"text":"не брать"}
        ]
    });
    let (_, page) = read(a, &who, &file, true, query, history.clone()).unwrap();
    assert!(page["peer"].get("fingerprint").is_none());
    assert!(page.get("peerKey").is_none() && page.get("key").is_none());
    assert_eq!(page["messages"][0]["protection"], "legacy");
    assert_eq!(page["messages"][1]["protection"], "encrypted");
    assert_eq!(page["messages"][1]["text"], "Привет");
    assert_eq!(page["messages"][2]["protection"], "invalid");
    assert_ne!(page["messages"][2]["text"], "не брать");
    let load = || Vault::load(&file, &who).unwrap().unwrap();
    assert_eq!(load().peers.get("bob"), Some(&peer));
    assert!(matches!(Vault::load(&file, &account("carol")), Err(LOCKED)));
    let mut other = history.clone();
    other["owner"] = json!("carol");
    assert_eq!(
        read(load(), &who, &file, true, query, other).unwrap_err(),
        "account_changed"
    );
    let mut other = history.clone();
    other["peer"]["id"] = json!("carol");
    assert_eq!(
        read(load(), &who, &file, true, query, other).unwrap_err(),
        KEY
    );
    for replacement in [Value::Null, json!(keys(&account("carol")).public())] {
        let mut changed = history.clone();
        changed["peerKey"] = replacement;
        let (_, page) = read(load(), &who, &file, true, query, changed).unwrap();
        assert_eq!(page["peer"]["protection"], "changed");
        assert!(page["peer"].get("fingerprint").is_none());
        assert_eq!(page["messages"][1]["protection"], "invalid");
        assert_eq!(load().peers.get("bob"), Some(&peer));
    }
}

#[test]
fn sending_never_forwards_a_draft_and_checks_the_stored_echo() {
    let who = account("alice");
    let mut a = keys(&who);
    let b = keys(&account("bob"));
    let draft = json!({"peer":"bob","nonce":OP,"text":"private-test-draft"}).to_string();
    assert_eq!(
        send(&a, &who, draft.as_bytes(), no_network).unwrap_err(),
        "peer_update_required"
    );
    a.peers.insert("bob".to_owned(), b.public());
    for text in [" ".to_owned(), "\u{202e}".into(), "a".repeat(1001)] {
        let invalid = json!({"peer":"bob","nonce":OP,"text":text}).to_string();
        assert_eq!(
            send(&a, &who, invalid.as_bytes(), no_network).unwrap_err(),
            INVALID
        );
    }
    let mut original = None;
    let (_, sent) = send(&a, &who, draft.as_bytes(), |route, body| {
        assert_eq!(route, "direct/secure");
        let packet: Value = serde_json::from_slice(body).unwrap();
        assert!(packet.get("text").is_none());
        assert!(!packet.to_string().contains("private-test-draft"));
        assert_eq!(packet["senderKey"], a.public());
        assert_eq!(packet["recipientKey"], b.public());
        let reply = json!({"message":{"mine":true,"id":2,"nonce":OP,"sealed":packet["sealed"]}});
        original = Some(reply.clone());
        Ok((200, reply))
    })
    .unwrap();
    assert_eq!(sent, json!({"sent":true,"id":2}));
    let original = original.unwrap();
    let retry = |plaintext: &str| {
        send(&a, &who, plaintext.as_bytes(), |_, _| {
            Ok((200, original.clone()))
        })
    };
    assert_eq!(retry(&draft).unwrap().1, sent);
    assert_eq!(
        retry(&draft.replace("private-test-draft", "different")).unwrap_err(),
        "message_changed"
    );
}

#[test]
fn second_device_requires_recovery_verified_against_the_current_account() {
    let first = Scratch::new();
    let second = Scratch::new();
    let who = account("alice");
    let f1 = path(&first.0, &who);
    let f2 = path(&second.0, &who);
    let mut enrolled = Value::Null;
    setup(&who, &f1, |route, bytes| {
        assert_eq!(route, "direct/identity");
        let body: Value = serde_json::from_slice(bytes).unwrap();
        assert_eq!(body.as_object().unwrap().len(), 1);
        if !body["key"].is_null() {
            assert!(f1.exists());
            enrolled = body["key"].clone();
        }
        Ok((200, json!({"owner":"alice","key":enrolled})))
    })
    .unwrap();
    assert!(enrolled.is_string());
    let check = |route: &str, bytes: &[u8]| {
        assert_eq!(route, "direct/identity");
        assert_eq!(bytes, br#"{"key":null}"#);
        Ok((200, json!({"owner":"alice","key":enrolled})))
    };
    assert_eq!(setup(&who, &f2, check).unwrap_err(), LOCKED);
    assert!(!f2.exists());
    let proof = br#"{"password":"fixture-password"}"#;
    let denied = dispatch(&first.0, &who, "direct/export", proof, |_, _| {
        Ok((401, json!({"error":"invalid_credentials"})))
    })
    .unwrap();
    assert_eq!(denied.0, 401);
    assert!(denied.1.get("code").is_none());
    let (_, recovery) = dispatch(&first.0, &who, "direct/export", proof, |route, body| {
        assert_eq!(route, "direct/prove");
        assert_eq!(body, proof);
        Ok((200, json!({"owner":"alice","key":enrolled})))
    })
    .unwrap();
    let code = recovery["code"].as_str().unwrap();
    assert!(code.starts_with(CODE) && code.len() == 47);
    assert!(fs::read(&f1)
        .unwrap()
        .windows(code.len())
        .all(|s| s != code.as_bytes()));
    let confused = json!({"password":code}).to_string();
    assert_eq!(
        dispatch(
            &first.0,
            &who,
            "direct/export",
            confused.as_bytes(),
            no_network
        )
        .unwrap_err(),
        "invalid_credentials"
    );
    let other = json!({"code":format!("{CODE}{}",B64.encode(random::<32>().unwrap()))});
    assert_eq!(
        restore(&who, &f2, other.to_string().as_bytes(), check).unwrap_err(),
        "invalid_recovery"
    );
    assert!(!f2.exists());
    let restore_body = recovery.to_string();
    let (_, ok) = restore(&who, &f2, restore_body.as_bytes(), check).unwrap();
    assert_eq!(ok, json!({"ready":true}));
    let recovered = Vault::load(&f2, &who).unwrap().unwrap();
    assert_eq!(recovered.public(), enrolled);
    assert!(!recovered.pending);

    // Both machines originally saw no key. The server accepted only the first.
    let third = Scratch::new();
    let f3 = path(&third.0, &who);
    let race = setup(&who, &f3, |_, bytes| {
        let first_check = bytes == br#"{"key":null}"#;
        Ok((
            200,
            json!({"owner":"alice","key":if first_check {Value::Null}else{enrolled.clone()}}),
        ))
    });
    assert_eq!(race.unwrap_err(), LOCKED);
    assert!(Vault::load(&f3, &who).unwrap().unwrap().pending);
    assert!(restore(&who, &f3, restore_body.as_bytes(), check).is_ok());
    assert_eq!(Vault::load(&f3, &who).unwrap().unwrap().public(), enrolled);
    let known = keys(&who);
    known.save(&f3).unwrap();
    assert_eq!(
        restore(&who, &f3, restore_body.as_bytes(), check).unwrap_err(),
        KEY
    );
    assert_eq!(
        Vault::load(&f3, &who).unwrap().unwrap().public(),
        known.public()
    );
}
