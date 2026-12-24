//! What the real clients offer on the wire. pqc_tls.rs checks the provider;
//! this reads the ClientHello each agent sends, so an agent built on another
//! provider is seen too.

mod common;

use common::rsa_pem;
use std::io::Read;
use std::net::TcpListener;
use std::process::Command;
use temper_triage::net::{AppKey, RealGitHub, RealWarte};
use temper_triage::route::Route;
use temper_triage::{GitHub, Warte};

const X25519MLKEM768: u16 = 0x11ec;

/// The supported_groups of a ClientHello (RFC 8446, 4.1.2 and 4.2.7).
fn groups(record: &[u8]) -> Vec<u16> {
    let u16_at = |i: usize| u16::from_be_bytes([record[i], record[i + 1]]);
    assert_eq!((record[0], record[5]), (22, 1), "a ClientHello");
    let mut i = 5 + 4 + 2 + 32;
    i += 1 + record[i] as usize; // session id
    i += 2 + u16_at(i) as usize; // cipher suites
    i += 1 + record[i] as usize; // compression
    let end = i + 2 + u16_at(i) as usize;
    i += 2;
    while i < end {
        let (kind, len) = (u16_at(i), u16_at(i + 2) as usize);
        if kind == 10 {
            let list = i + 6..i + 4 + len;
            return list.step_by(2).map(u16_at).collect();
        }
        i += 4 + len;
    }
    vec![]
}

/// Runs `client` against a local port and returns the groups it offered.
fn offered(client: impl FnOnce(String)) -> Vec<u16> {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("https://{}", l.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut s, _) = l.accept().unwrap();
        let mut head = [0u8; 5];
        s.read_exact(&mut head).unwrap();
        let mut rest = vec![0u8; u16::from_be_bytes([head[3], head[4]]) as usize];
        s.read_exact(&mut rest).unwrap();
        [head.to_vec(), rest].concat()
    });
    client(url);
    groups(&server.join().unwrap())
}

#[test]
fn every_real_client_offers_the_hybrid_group_first() {
    let dir = std::env::temp_dir().join(format!("temper-triage-hello-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let ca = dir.join("ca.pem");
    let out = Command::new("openssl")
        .args([
            "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        ])
        .args(["-subj", "/CN=hello-test-ca", "-keyout"])
        .arg(dir.join("ca.key"))
        .arg("-out")
        .arg(&ca)
        .output()
        .expect("openssl runs");
    assert!(out.status.success(), "openssl req");

    let github = offered(|url| {
        let key = AppKey::from_pem(&rsa_pem()).unwrap();
        let mut gh = RealGitHub::new(&url, "pulseengine", 1, key);
        assert!(gh.call(&Route::App, None).is_err(), "no handshake");
    });
    let warte = |ca: Option<&str>| {
        offered(|url| {
            let mut w = RealWarte::new(&url, "w", ca).unwrap();
            assert!(w.offer().is_err(), "no handshake");
        })
    };
    let (public, private) = (warte(None), warte(ca.to_str()));
    let _ = std::fs::remove_dir_all(&dir);
    for (who, g) in [
        ("GitHub", github),
        ("warte, public roots", public),
        ("warte, own CA", private),
    ] {
        assert_eq!(g.first(), Some(&X25519MLKEM768), "{who}: {g:04x?}");
        assert!(
            g.len() > 1,
            "{who} still offers a classical group: {g:04x?}"
        );
    }
}
