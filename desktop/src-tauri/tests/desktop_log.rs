//! `desktop_log`: a `desktop.log` that cannot be opened or rotated makes the
//! logger fall back to stdout with a warning instead of failing the app's
//! setup. Runs on Tauri's mock runtime; the logger is never installed.

use std::fs;

use wardrobe_desktop_lib::{desktop_log, DESKTOP_LOG_NAME};

fn log_file(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join(format!("{DESKTOP_LOG_NAME}.log"))
}

#[test]
fn desktop_log_writes_to_the_log_dir() {
    let dir = tempfile::tempdir().unwrap();
    let app = tauri::test::mock_app();
    let (parts, warning) = desktop_log(app.handle(), dir.path());
    assert!(parts.is_some());
    assert_eq!(warning, None);
    assert!(log_file(dir.path()).is_file());
}

#[test]
fn desktop_log_falls_back_when_the_file_cannot_be_opened() {
    let dir = tempfile::tempdir().unwrap();
    // A directory where the file should be: opening it fails on every OS.
    fs::create_dir(log_file(dir.path())).unwrap();
    let app = tauri::test::mock_app();
    let (parts, warning) = desktop_log(app.handle(), dir.path());
    assert!(parts.is_some(), "the stdout logger is still returned");
    let warning = warning.expect("a warning");
    assert!(warning.contains("desktop.log"), "{warning}");
    assert!(log_file(dir.path()).is_dir());
}

/// An oversized `desktop.log` held open without delete sharing: the plugin's
/// rotation (`remove_file`) fails, which used to panic at every launch.
#[cfg(windows)]
#[test]
fn desktop_log_falls_back_when_an_oversized_file_is_locked() {
    use std::os::windows::fs::OpenOptionsExt;
    use wardrobe_desktop_lib::DESKTOP_LOG_MAX_BYTES;

    let dir = tempfile::tempdir().unwrap();
    let path = log_file(dir.path());
    fs::write(&path, vec![b'x'; DESKTOP_LOG_MAX_BYTES as usize + 1]).unwrap();
    // FILE_SHARE_READ | FILE_SHARE_WRITE, no FILE_SHARE_DELETE.
    let holder = fs::OpenOptions::new()
        .read(true)
        .share_mode(1 | 2)
        .open(&path)
        .unwrap();
    let app = tauri::test::mock_app();
    let (parts, warning) = desktop_log(app.handle(), dir.path());
    assert!(parts.is_some());
    assert!(warning.is_some());
    drop(holder);
    assert_eq!(
        fs::metadata(&path).unwrap().len(),
        DESKTOP_LOG_MAX_BYTES + 1,
        "the locked file is left alone"
    );
}
