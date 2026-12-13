fn main() {
    println!("cargo:rerun-if-changed=windows.rc");
    println!("cargo:rerun-if-changed=src/assets/soundwave.ico");
    let version = env!("CARGO_PKG_VERSION");
    let resource_version = format!("SOUNDWAVE_VERSION={},0", version.replace('.', ","));
    let version_string = format!("SOUNDWAVE_VERSION_TEXT={version}");
    embed_resource::compile("windows.rc", [resource_version, version_string])
        .manifest_optional()
        .expect("compile soundwave Windows resources");
}
