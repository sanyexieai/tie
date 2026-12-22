mod common;
mod backend_session;
mod backend_sync;
mod local;
mod mobile;
mod path_probe;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod runtime_environment;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod mcp_environment;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod agent_environment;
mod s3;
mod saf;
mod update;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod ai_cli;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod codex_mcp;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod agent_mcp_probe;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod credentials;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod skills;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod launch_files;
#[cfg(windows)]
mod windows_instance;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::Manager;

#[tauri::command]
fn load_mobile_workspace(app: tauri::AppHandle) -> Result<common::WorkspaceSnapshot, String> {
    mobile::load_mobile_workspace(&app)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn set_desktop_window_icon(app: &tauri::App) {
    if let Some(icon) = app.default_window_icon().cloned() {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_icon(icon);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let Some(instance) = windows_instance::claim(&context.config().identifier) else {
        return;
    };
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.manage(instance);

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .manage(launch_files::PendingOpenFiles::default())
        .manage(desktop::temporary::TemporaryWorkspaces::default());

    #[cfg(not(any(windows, target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(activate));

    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .plugin(saf::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = match update::updater_builder() {
        Ok(updater) => builder.plugin(updater.build()),
        Err(error) => {
            eprintln!("自动更新暂不可用：{error}");
            builder
        }
    };

    builder
        .setup(|_app| {
            #[cfg(windows)]
            windows_instance::listen(_app.handle().clone())?;
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                set_desktop_window_icon(_app);
                let args = std::env::args().collect::<Vec<_>>();
                let cwd = std::env::current_dir()?;
                launch_files::enqueue(_app.handle(), &args, &cwd);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            windows_instance::report_restart_state,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            launch_files::consume_open_file_paths,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            credentials::page_device_password_load,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            credentials::page_device_password_save,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            credentials::page_device_password_forget,
            update::download_update_file,
            update::open_downloaded_update,
            load_mobile_workspace,
            s3::load_s3_provider_metadata,
            s3::load_s3_providers,
            s3::save_s3_providers,
            s3::upsert_s3_provider,
            s3::remove_s3_provider_config,
            s3::save_s3_credentials,
            s3::remove_s3_credentials,
            s3::test_s3_connection,
            s3::list_s3_page_index,
            s3::load_s3_pages,
            s3::load_s3_pages_by_ids,
            s3::save_s3_page,
            s3::permanently_delete_s3_pages,
            s3::list_s3_page_revisions,
            s3::read_s3_page_revision,
            s3::copy_s3_history_to_s3,
            s3::copy_s3_assets_to_s3,
            s3::list_s3_page_assets,
            s3::save_s3_page_asset,
            s3::read_s3_page_asset,
            s3::files::list_s3_workspace_files,
            s3::files::resolve_s3_workspace_file,
            s3::files::ingest_s3_workspace_file,
            s3::files::prepare_s3_workspace_file,
            local::commands::load_workspace,
            local::commands::page_file_path,
            local::commands::list_workspace_views,
            local::commands::save_workspace_view,
            local::commands::update_workspace_view_members,
            local::commands::delete_workspace_view,
            local::commands::export_tie_file,
            local::commands::save_page,
            local::commands::add_storage_source,
            local::commands::remove_storage_source,
            local::commands::rename_storage_source,
            local::commands::rename_workspace,
            local::commands::list_file_page_assets,
            local::commands::save_file_page_asset,
            local::commands::read_file_page_asset,
            local::commands::list_workspace_files,
            local::commands::resolve_workspace_file,
            local::commands::ingest_workspace_file,
            local::commands::import_workspace_copy,
            local::commands::begin_workspace_upload,
            local::commands::write_workspace_upload_chunk,
            local::commands::finish_workspace_upload,
            local::commands::native_path_exists,
            local::commands::native_path_stat,
            local::commands::read_native_file_bytes,
            local::commands::read_native_file_range,
            local::commands::write_temp_file_bytes,
            saf::pick_native_resource,
            saf::open_native_resource,
            local::commands::list_page_revisions,
            local::commands::read_page_protection_bundle,
            local::commands::replace_page_protection_bundle,
            local::commands::read_page_revision,
            local::commands::restore_page_revision,
            local::commands::export_page_markdown,
            local::commands::permanently_delete_pages,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::transfer_page_storage,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::import_markdown_files,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::open_markdown_files,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::copy_page_sidecars,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::copy_file_history_to_s3,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::copy_s3_history_to_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::copy_file_assets_to_s3,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::copy_s3_assets_to_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::export_page_markdown_bundle,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::export_page_closure,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::tie_bundle::open_tie_entry,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::tie_bundle::pack_workspace_tiez,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::tie_bundle::unpack_tiez_to_dir,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::tie_bundle::ensure_source_solution,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::git_sync::git_enable_sync,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::git_sync::git_sync_workspace,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::git_sync::git_runtime_status,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::git_sync::git_ensure_runtime,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::git_sync::list_page_audit_events,
            backend_session::load_backend_session,
            backend_session::refresh_backend_session,
            backend_session::save_backend_session,
            backend_session::clear_backend_session,
            backend_sync::backend_directory_bindings,
            backend_sync::confirm_backend_binding,
            backend_sync::backend_sync_cursor,
            backend_sync::sync_backend_workspace,
            backend_sync::resolve_backend_sync_conflict,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::backend_sync::list_page_reviews,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::backend_sync::add_page_opinion,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::backend_sync::merge_page_reviews,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            desktop::backend_sync::resolve_page_opinion,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            common::settings::read_private_relations,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            common::settings::save_private_relations,
            common::settings::get_device_identity,
            common::settings::get_change_origin,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            ai_cli::ai_cli_status,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            ai_cli::ai_cli_suggest_tags,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            codex_mcp::refresh_startup_integrations,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            codex_mcp::locate_tie_cli,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            codex_mcp::agent_mcp_status,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            codex_mcp::configure_agent_mcp,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            agent_environment::ensure_agent_mcp_environment,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            codex_mcp::verify_agent_mcp,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            codex_mcp::set_mcp_source_path,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::list_skill_connections,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::list_skill_scan_roots,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::list_extra_skill_scan_roots,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::add_skill_scan_root,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::remove_skill_scan_root,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::scan_skills,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::connect_skill,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::disconnect_skill,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::read_skill_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            skills::write_skill_file,
        ])
        .build(context)
        .expect("error while building Tie app")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let mut args = vec![String::new()];
                args.extend(urls.into_iter().map(|url| url.to_string()));
                if let Ok(cwd) = std::env::current_dir() {
                    launch_files::enqueue(_app, &args, &cwd);
                }
            }
        });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn activate(app: &tauri::AppHandle, args: Vec<String>, cwd: String) {
    launch_files::enqueue(app, &args, std::path::Path::new(&cwd));
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
