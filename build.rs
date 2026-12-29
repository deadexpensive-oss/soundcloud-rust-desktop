use std::env;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu") {
        println!("cargo:rustc-link-arg=-Wl,--stack,8388608");
    }
    println!("cargo:rerun-if-changed=windows.rc");
    println!("cargo:rerun-if-changed=src/assets/soundwave.ico");
    let version = env!("CARGO_PKG_VERSION");
    let resource_version = format!("SOUNDWAVE_VERSION={},0", version.replace('.', ","));
    let version_string = format!("SOUNDWAVE_VERSION_TEXT={version}");
    embed_resource::compile("windows.rc", [resource_version, version_string])
        .manifest_optional()
        .expect("compile soundwave Windows resources");
}
