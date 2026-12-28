//! Local-first Markdown workspace storage for Tie.
//!
//! Pure filesystem operations — no Tauri dependency.

pub mod changes;
pub mod api;
pub mod backend_session;
pub mod runtime_environment;
pub mod sync_binding;
pub mod export;
pub mod encryption;
pub mod protection;
pub mod git_sync;
pub mod files;
pub mod io;
pub mod links;
pub mod pack;
pub mod page;
pub mod paths;
mod search;
mod views;
pub mod settings;
pub mod private_catalog;
pub mod private_workspace;
pub mod knowledge;
pub mod solution;
pub mod workspace;

pub use api::*;
pub use export::*;
pub use protection::*;
pub use files::*;
pub use io::*;
pub use links::*;
pub use pack::*;
pub use page::*;
pub use paths::*;
pub use search::{SearchIndexStatus, SearchMode};
pub use views::{resolve_members, with_view_lock, ResolvedView, ViewDefinition, ViewMember, ViewMembersPatch, ViewReason};
pub use settings::*;
pub use solution::*;
pub use workspace::*;
pub use tie_common::*;
