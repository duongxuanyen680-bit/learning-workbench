#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod address;
mod protocol;
mod shell;
mod trial;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    trial::run()
}
