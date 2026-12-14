pub mod cef_runtime;
mod commands;
mod config;
mod git;
mod models;
#[cfg(target_os = "linux")]
pub mod window_x11;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .runtime(
            // `Vulkan` habilita o backend Vulkan do CEF: sem ele o Chromium não
            // oferece adaptador WebGPU no Linux (a geração de IA usa WebGPU).
            {
            let cef = tauri_runtime_cef::Cef::default().enable_features(["Vulkan"]);
            #[cfg(target_os = "linux")]
            let cef = if unsafe { libc::geteuid() } == 0 || std::env::var_os("GITLUNA_NO_SANDBOX").is_some() {
                cef.sandbox(tauri_runtime_cef::SandboxPolicy::Disabled)
            } else {
                cef
            };
            cef
        },
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(commands::repository::CloneProcessState::default())
        .manage(commands::github::GithubCredentialState::default())
        .manage(commands::watcher::WatcherState::default())
        .manage(commands::terminal::TerminalState::default())
        .setup(|_app| {
            #[cfg(target_os = "linux")]
            {
                // Bug conhecido do tauri-runtime-cef: o MessagePumpGlib do
                // Chromium deixa um GSource ocioso com timeout 0 no contexto
                // GLib, e o loop do GTK passa a girar a 100% de CPU. O CEF já
                // foi inicializado quando o setup roda, então removemos a fonte
                // antes do event loop começar.
                let destroyed = cef_runtime::destroy_chromium_work_source();

                if destroyed == 0 {
                    eprintln!(
                        "GitLuna: Chromium GLib work source não encontrado; o app pode consumir CPU ocioso."
                    );
                }
            }

            Ok(())
        })
        .on_page_load(|webview, _payload| {
            #[cfg(target_os = "linux")]
            {
                // O GTK4 do runtime CEF cria uma GtkApplication anônima e deixa
                // WM_CLASS vazio; sem ele o GNOME não associa a janela ao
                // .desktop do app (ícone genérico, sem agrupamento).
                let app_name = webview.app_handle().package_info().name.clone();
                window_x11::schedule_identity(webview.window(), app_name);
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::repository::inspect_repository,
            commands::repository::clone_repository,
            commands::repository::cancel_clone,
            commands::repository::get_repository_references,
            commands::repository::get_repository_worktrees,
            commands::repository::add_repository_worktree,
            commands::repository::remove_repository_worktree,
            commands::repository::compare_repository_branches,
            commands::repository::get_branch_comparison_file_diff,
            commands::repository::get_branch_comparison_file_preview,
            commands::repository::get_repository_remote,
            commands::repository::set_repository_remote_url,
            commands::repository::set_repository_ssh_key,
            commands::repository::get_repository_operation,
            commands::repository::continue_repository_operation,
            commands::repository::abort_repository_operation,
            commands::repository::get_repository_signature,
            commands::repository::get_repository_status,
            commands::repository::get_repository_conflicts,
            commands::repository::resolve_repository_conflict,
            commands::repository::resolve_repository_conflict_side,
            commands::repository::stage_repository_files,
            commands::repository::unstage_repository_files,
            commands::repository::stage_repository_hunk,
            commands::repository::unstage_repository_hunk,
            commands::repository::discard_repository_file,
            commands::repository::commit_repository,
            commands::repository::get_last_commit_message,
            commands::repository::revert_commit,
            commands::repository::cherry_pick_commit,
            commands::repository::get_undo_candidate,
            commands::repository::undo_last_operation,
            commands::repository::get_repository_staged_diff,
            commands::repository::get_repository_file_diff,
            commands::repository::get_repository_file_preview,
            commands::repository::stash_repository,
            commands::repository::apply_stash,
            commands::repository::apply_stash_files,
            commands::repository::rename_stash,
            commands::repository::drop_stash,
            commands::repository::get_stash_files,
            commands::repository::get_stash_file_diff,
            commands::repository::get_repository_commits,
            commands::repository::get_commit_files,
            commands::repository::get_commit_file_diff,
            commands::repository::get_commit_file_preview,
            commands::repository::get_file_blame,
            commands::repository::get_file_history,
            commands::repository::fetch_repository,
            commands::repository::pull_repository,
            commands::repository::push_repository,
            commands::repository::checkout_branch,
            commands::repository::merge_branch,
            commands::repository::rebase_branch,
            commands::repository::checkout_commit,
            commands::repository::create_branch,
            commands::repository::rename_branch,
            commands::repository::delete_branch,
            commands::repository::delete_remote_branch,
            commands::repository::get_repository_tags,
            commands::repository::create_repository_tag,
            commands::repository::delete_repository_tag,
            commands::repository::push_repository_tags,
            commands::repository::push_repository_tag,
            commands::terminal::get_available_shells,
            commands::terminal::create_terminal_session,
            commands::terminal::write_terminal,
            commands::terminal::resize_terminal,
            commands::terminal::close_terminal,
            commands::github::start_device_flow,
            commands::github::poll_device_flow,
            commands::github::list_repositories,
            commands::github::list_public_repositories,
            commands::github::disconnect_account,
            commands::ssh::list_ssh_keys,
            commands::ssh::inspect_ssh_key,
            commands::ssh::create_ssh_key,
            commands::ssh::test_ssh_connection,
            commands::watcher::watch_repository,
            commands::watcher::unwatch_repository,
            commands::system::ping,
            commands::system::toggle_devtools,
            commands::window::start_window_drag
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
