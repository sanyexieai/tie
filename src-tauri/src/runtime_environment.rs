use std::path::Path;
use tauri::AppHandle;

pub(crate) fn prepare(app: &AppHandle, cli: Option<&Path>) -> Result<(), String> {
    tie_storage::local::runtime_environment::prepare(&crate::common::app_data_dir(app)?, cli)
}
