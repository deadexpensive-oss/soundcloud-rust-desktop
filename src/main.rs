#![cfg_attr(
    all(windows, not(debug_assertions), not(test)),
    windows_subsystem = "windows"
)]

#[cfg(windows)]
mod account;
#[cfg(windows)]
mod app_icons;
#[cfg(windows)]
mod audio;
#[cfg(windows)]
mod catalog;
#[cfg(windows)]
mod desktop;
#[cfg(windows)]
mod discord;
#[cfg(windows)]
mod links;
#[cfg(windows)]
mod native;
#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod update;

#[cfg(windows)]
fn main() {
    if let Err(error) = desktop::run() {
        desktop::startup_error(&error.to_string());
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("This build supports Windows only.");
}
