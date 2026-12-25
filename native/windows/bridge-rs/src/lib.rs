//! Protocol types for the tangu-computer-use Windows helper.
//!
//! This crate provides the JSON-lines protocol types used to communicate
//! between the TypeScript host and the Rust helper binary.

pub mod agent_marker;
pub mod capture;
#[cfg(windows)]
pub mod desktop_window;
#[cfg(windows)]
pub mod overlay;
pub mod error;
pub mod foreground;
#[cfg(windows)]
pub mod hotkey;
pub mod hotkey_logic;
pub mod input;
pub mod protocol;
#[cfg(windows)]
pub mod recorder;
pub mod recorder_logic;
pub mod refs;
pub mod state;
#[cfg(windows)]
pub mod touches;
pub mod uia;
pub mod window;
#[cfg(windows)]
pub mod windows_pointer;
#[cfg(windows)]
pub mod ocr;
#[cfg(windows)]
mod winrt;

pub use error::{ErrorCode, ProtocolError};
pub use protocol::{Request, Response};
