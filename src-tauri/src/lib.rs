mod project_notes;
mod worktrees;
mod data_migration;
mod cluster;
mod fleet;
mod basalt;
mod checkpoints;
mod code;
mod cpu;
mod gguf;
pub mod fs;
mod lsp;
pub mod mcp;
pub mod model;
mod project_index;
mod resources;
mod public_web;
pub mod search;
pub mod shell;

use tauri::{AppHandle, Manager};

#[tauri::command]
fn get_app_data_dir(app: AppHandle) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app_data_dir: {}", e))?;
    std::fs::create_dir_all(dir.join("workspace")).map_err(|e| format!("Failed to create app_data_dir: {}", e))?;
    Ok(dir.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    if let Err(err) = data_migration::before_start(&context.config().identifier) {
        data_migration::report_fatal(&format!(
            "Cannot migrate Gleipnir data. Close older instances and check directory permissions.\n\n{err}"
        ));
        std::process::exit(1);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .manage(basalt::Setup::default())
        .manage(fleet::Tunnels::default())
        .manage(fleet::inference::Session::default())
        .manage(shell::ShellManager::default())
        .manage(mcp::McpManager::default())
        .manage(model::ModelManager::default())
        .invoke_handler(tauri::generate_handler![
            get_app_data_dir,
            public_web::public_get,
            fs::inside_workspace,
            basalt::basalt_setup,
            basalt::basalt_cancel,
            basalt::basalt_draft_status,
            project_index::project_index,
            checkpoints::checkpoint,
            project_notes::project_notes,
            worktrees::worktree,
            code::code_symbol,
            code::project_rules,
            code::syntax_issue,
            lsp::lsp_query,
            lsp::lsp_cancel,
            cluster::cluster_rpc,
            fleet::fleet_action,
            fleet::inference::distributed,
            cpu::cpu_info,
            gguf::gguf_kv_bytes,
            cpu::cpu_port_available,
            resources::system_resources,
            fs::fs_read_text,
            fs::fs_write_text,
            fs::fs_list_dir,
            fs::fs_stat,
            fs::fs_remove_file,
            fs::fs_write_binary,
            fs::fs_read_binary_base64,
            search::search_text,
            search::find_files,
            shell::shell_start,
            shell::shell_write_stdin,
            shell::shell_kill,
            shell::shell_status,
            shell::shell_list,
            mcp::mcp_spawn,
            mcp::mcp_send,
            mcp::mcp_kill,
            model::model_start,
            model::model_stop,
            model::model_log_tail,
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                app_handle.state::<fleet::inference::Session>().stop();
                app_handle.state::<fleet::Tunnels>().close();
                lsp::stop_sync();
                app_handle.state::<shell::ShellManager>().stop_all_sync();
                app_handle.state::<mcp::McpManager>().stop_all_sync();
                app_handle.state::<model::ModelManager>().stop_sync();
            }
        });
}
