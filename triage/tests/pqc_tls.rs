//! Owner decision pqc-tls: every TLS client here negotiates X25519MLKEM768
//! with a server that offers it. An in-memory rustls handshake runs the
//! client side on `net::tls_provider()` (the provider every ureq agent in
//! net.rs is built with) against a server that supports both the hybrid and
//! the classical groups, and reads back the group the two agreed on. A
//! classical-only client must come out as X25519 in the same harness, which
//! shows the check can fail.

use rustls::crypto::{aws_lc_rs, CryptoProvider};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::{
    ClientConfig, ClientConnection, NamedGroup, RootCertStore, ServerConfig, ServerConnection,
};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use temper_triage::net::tls_provider;

/// A throwaway CA and a `localhost` leaf it signed, made with the openssl
/// CLI the other TLS tests already need: (CA, leaf, leaf key).
fn certs(
    dir: &Path,
) -> (
    CertificateDer<'static>,
    CertificateDer<'static>,
    PrivateKeyDer<'static>,
) {
    let run = |args: &[&str]| {
        let out = Command::new("openssl")
            .args(args)
            .current_dir(dir)
            .output()
            .expect("openssl runs");
        assert!(
            out.status.success(),
            "openssl {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run(&[
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=pqc-test-ca",
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
    ]);
    run(&[
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-keyout",
        "leaf.key",
        "-out",
        "leaf.csr",
    ]);
    std::fs::write(
        dir.join("ext.cnf"),
        "basicConstraints=critical,CA:FALSE
subjectAltName=DNS:localhost
",
    )
    .unwrap();
    run(&[
        "x509",
        "-req",
        "-in",
        "leaf.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "1",
        "-extfile",
        "ext.cnf",
        "-out",
        "leaf.pem",
    ]);
    let pem = |f: &str| CertificateDer::from_pem_file(dir.join(f)).expect("cert pem");
    let key = PrivateKeyDer::from_pem_file(dir.join("leaf.key")).expect("key pem");
    (pem("ca.pem"), pem("leaf.pem"), key)
}

/// The key-exchange group a full handshake settles on.
fn negotiated(
    client: Arc<CryptoProvider>,
    ca: &CertificateDer<'static>,
    leaf: &CertificateDer<'static>,
    key: &PrivateKeyDer<'static>,
) -> NamedGroup {
    let server = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![leaf.clone()], key.clone_key())
        .unwrap();
    let mut roots = RootCertStore::empty();
    roots.add(ca.clone()).unwrap();
    let client = ClientConfig::builder_with_provider(client)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let mut c = ClientConnection::new(Arc::new(client), ServerName::try_from("localhost").unwrap())
        .unwrap();
    let mut s = ServerConnection::new(Arc::new(server)).unwrap();
    for _ in 0..10 {
        if !c.is_handshaking() && !s.is_handshaking() {
            break;
        }
        let mut buf = Vec::new();
        while c.wants_write() {
            c.write_tls(&mut buf).unwrap();
        }
        s.read_tls(&mut buf.as_slice()).unwrap();
        s.process_new_packets().unwrap();
        buf.clear();
        while s.wants_write() {
            s.write_tls(&mut buf).unwrap();
        }
        c.read_tls(&mut buf.as_slice()).unwrap();
        c.process_new_packets().unwrap();
    }
    assert!(!c.is_handshaking(), "handshake did not finish");
    c.negotiated_key_exchange_group()
        .expect("a group was negotiated")
        .name()
}

#[test]
fn every_client_negotiates_x25519mlkem768() {
    let dir = std::env::temp_dir().join(format!("temper-triage-pqc-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (ca, leaf, key) = certs(&dir);

    assert_eq!(
        negotiated(tls_provider(), &ca, &leaf, &key),
        NamedGroup::X25519MLKEM768
    );

    // Negative control: a client without the hybrid falls back to X25519,
    // and the assertion above would have caught it.
    let classical = CryptoProvider {
        kx_groups: vec![aws_lc_rs::kx_group::X25519],
        ..aws_lc_rs::default_provider()
    };
    assert_eq!(
        negotiated(Arc::new(classical), &ca, &leaf, &key),
        NamedGroup::X25519
    );
    let _ = std::fs::remove_dir_all(&dir);
}
