fn main() {
    println!("cargo:rerun-if-changed=windows.rc");
    println!("cargo:rerun-if-changed=src/assets/soundwave.ico");
    embed_resource::compile("windows.rc", embed_resource::NONE)
        .manifest_optional()
        .expect("compile soundwave Windows resources");
}
