// SPDX-License-Identifier: AGPL-3.0-or-later
//! Standalone relay server. Client NAT traversal is intentionally not included.
mod protocol;
pub use protocol::*;
#[cfg(feature = "server")]
mod bandwidth;
#[cfg(feature = "server")]
mod server;
#[cfg(feature = "server")]
pub use server::{Relay, RelayLimits};
#[cfg(feature = "server")]
mod stun_server;
#[cfg(feature = "server")]
pub use stun_server::spawn_stun_server;
