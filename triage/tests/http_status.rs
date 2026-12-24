//! Only a 2xx answer is a success. A redirect is not followed, and one with a
//! well-formed body does not count as a posted comment, an offer or a done mark.

mod common;

use common::{rsa_pem, serve, Server};
use serde_json::json;
use temper_triage::net::{AppKey, RealGitHub, RealWarte};
use temper_triage::reply::Outcome;
use temper_triage::route::{RepoName, Route};
use temper_triage::{GitHub, Warte};

const REDIRECTS: [u16; 5] = [301, 302, 303, 307, 308];

/// Answers `status` to requests whose line contains `path`, 200 to the others.
fn answering(status: u16, path: &'static str) -> Server {
    serve(move |r| {
        if r.line.contains(path) {
            let body = json!({"slug": "temper", "ready": [{"repo": "demo", "number": 1}]});
            return (status, "Location: /elsewhere\r\n".into(), body.to_string());
        }
        // The installation, its token, and whatever /elsewhere would say.
        let ok = json!({"id": 5, "token": "t", "slug": "temper", "ready": []});
        (200, String::new(), ok.to_string())
    })
}

fn elsewhere(s: &Server) -> bool {
    let seen = s.seen.lock().unwrap();
    assert!(!seen.is_empty(), "the server was asked");
    seen.iter().any(|r| r.line.contains("/elsewhere"))
}

// rivet: verifies REQ-032
#[test]
fn github_redirects_are_errors() {
    let pem = rsa_pem();
    let post = Route::PostComment(RepoName::parse("demo").unwrap(), 7);
    let call = |status, route: &Route| {
        let s = answering(
            status,
            if *route == Route::App {
                "/app"
            } else {
                "/comments"
            },
        );
        let key = AppKey::from_pem(&pem).unwrap();
        let mut gh = RealGitHub::new(&s.url, "pulseengine", 1, key);
        let r = gh.call(route, Some(&json!({"body": "x"})));
        assert!(!elsewhere(&s), "{status} was followed");
        r
    };
    for status in REDIRECTS {
        for route in [&Route::App, &post] {
            let e = call(status, route).expect_err("a redirect is no success");
            assert!(e.ends_with(&format!("HTTP {status}")), "{e}");
        }
    }
    // Control: the same body with 200 or 201 is accepted.
    assert!(call(200, &Route::App).is_ok());
    assert!(call(201, &post).is_ok());
}

// rivet: verifies REQ-032
#[test]
fn warte_redirects_are_errors() {
    let warte = |s: &Server| RealWarte::new(&s.url, "w", None).unwrap();
    for status in REDIRECTS {
        let s = answering(status, "/api/triage");
        let offer = warte(&s).offer().expect_err("a redirect is no offer");
        assert!(offer.ends_with(&format!("HTTP {status}")), "{offer}");
        let done = warte(&s).done("demo", 1, Outcome::Replied);
        let done = done.expect_err("a redirect is no done mark");
        assert!(done.ends_with(&format!("HTTP {status}")), "{done}");
        assert!(!elsewhere(&s), "{status} was followed");
    }
    // Control: 200 is an offer and a mark; 422 says it is not queued.
    let ok = answering(200, "/api/triage");
    assert_eq!(warte(&ok).offer(), Ok(vec![("demo".to_string(), 1)]));
    assert_eq!(warte(&ok).done("demo", 1, Outcome::Replied), Ok(true));
    let not_queued = answering(422, "/api/triage/done");
    assert_eq!(
        warte(&not_queued).done("demo", 1, Outcome::Replied),
        Ok(false)
    );
}
