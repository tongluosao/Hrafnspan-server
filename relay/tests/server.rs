use hrafnspan_relay::{
    derive_session_token, hello_bytes, hello_bytes_with_token, Relay, RelayLimits, Role,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

struct Server(tokio::task::JoinHandle<()>);
impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}
async fn start(relay: Relay) -> (String, Server) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap().to_string();
    let task = tokio::spawn(async move {
        relay.serve_on(listener).await.unwrap();
    });
    (addr, Server(task))
}
async fn dial(addr: &str, role: Role, room: &str, token: Option<&str>) -> TcpStream {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let hello = match token {
        Some(token) => hello_bytes_with_token(role, room, token.as_bytes()).unwrap(),
        None => hello_bytes(role, room).unwrap(),
    };
    stream.write_all(&hello).await.unwrap();
    stream
}
async fn rejected(stream: &mut TcpStream) {
    let mut byte = [0u8];
    let result = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut byte))
        .await
        .unwrap();
    assert!(
        matches!(result, Ok(0) | Err(_)),
        "connection must be rejected"
    );
}
async fn forwards(mut a: TcpStream, mut b: TcpStream) {
    a.write_all(b"opaque-host-payload").await.unwrap();
    let mut bytes = [0; 19];
    tokio::time::timeout(Duration::from_secs(2), b.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&bytes, b"opaque-host-payload");
    b.write_all(b"return-data").await.unwrap();
    let mut back = [0; 11];
    tokio::time::timeout(Duration::from_secs(2), a.read_exact(&mut back))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&back, b"return-data");
}

#[tokio::test]
async fn legacy_v1_forwards_opaque_bytes_in_both_directions() {
    let (addr, _server) = start(Relay::new()).await;
    let a = dial(&addr, Role::Host, "legacy", None).await;
    let b = dial(&addr, Role::Client, "legacy", None).await;
    forwards(a, b).await;
}

#[tokio::test]
async fn authenticated_v2_preserves_bytes_sent_before_pairing() {
    let token = "standalone-relay-test-secret";
    let (addr, _server) = start(Relay::new().with_token(token)).await;
    let a = dial(&addr, Role::Host, "authenticated", Some(token)).await;
    let b = dial(&addr, Role::Client, "authenticated", Some(token)).await;
    forwards(a, b).await;
}

#[tokio::test]
async fn anonymous_and_wrong_token_connections_are_rejected() {
    let (addr, _server) = start(Relay::new().with_token("standalone-relay-test-secret")).await;
    rejected(&mut dial(&addr, Role::Host, "room", None).await).await;
    rejected(&mut dial(&addr, Role::Host, "room", Some("incorrect-test-secret")).await).await;
}

#[tokio::test]
async fn repeated_auth_proof_is_rejected() {
    let token = "standalone-relay-test-secret";
    let (addr, _server) = start(Relay::new().with_token(token)).await;
    let hello = hello_bytes_with_token(Role::Host, "replay", token.as_bytes()).unwrap();
    let mut first = TcpStream::connect(&addr).await.unwrap();
    first.write_all(&hello).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut duplicate = TcpStream::connect(&addr).await.unwrap();
    duplicate.write_all(&hello).await.unwrap();
    rejected(&mut duplicate).await;
}

#[tokio::test]
async fn worker_derived_session_token_is_accepted_for_its_room() {
    let secret = "standalone-relay-test-secret";
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let token = derive_session_token(secret, "s-example", now);
    let (addr, _server) = start(Relay::new().with_token(secret)).await;
    let a = dial(&addr, Role::Host, "s-example", Some(&token)).await;
    let b = dial(&addr, Role::Client, "s-example", Some(&token)).await;
    forwards(a, b).await;
    rejected(&mut dial(&addr, Role::Host, "s-other", Some(&token)).await).await;
}

#[tokio::test]
async fn punch_role_still_forwards_candidate_messages_without_running_algorithms() {
    let (addr, _server) = start(Relay::new()).await;
    let a = dial(&addr, Role::Punch, "candidate-channel", None).await;
    let b = dial(&addr, Role::Punch, "candidate-channel", None).await;
    forwards(a, b).await;
}

#[tokio::test]
async fn paired_sockets_continue_to_count_against_connection_quota() {
    let (addr, _server) = start(Relay::with_limits(RelayLimits {
        max_connections: 2,
        max_connections_per_ip: 2,
        ..RelayLimits::default()
    }))
    .await;
    let mut a = dial(&addr, Role::Host, "full", None).await;
    let mut b = dial(&addr, Role::Client, "full", None).await;
    a.write_all(b"x").await.unwrap();
    let mut byte = [0];
    b.read_exact(&mut byte).await.unwrap();
    let mut excess = TcpStream::connect(&addr).await.unwrap();
    rejected(&mut excess).await;
}
