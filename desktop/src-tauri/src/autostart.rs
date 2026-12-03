//! Launch at login, the part `tauri-plugin-autostart` leaves open on Windows.
//!
//! The plugin (through `auto-launch`) writes the `Run` registry value as
//! `<exe> --hidden` without quotes. For an install under a profile with a
//! space (`C:\Users\Jane Doe\...`) that is the unquoted-path ambiguity:
//! Windows may try `C:\Users\Jane.exe` first. The plugin has no setting for
//! the path, so the value is quoted here after the plugin wrote it, and at
//! every start for entries written by an earlier version.

/// `"<exe>" <args>` for a `Run` value that starts with the unquoted `exe`;
/// `None` when the value is already quoted or belongs to another program.
pub fn quoted_run_command(value: &str, exe: &str) -> Option<String> {
    if exe.is_empty() {
        return None;
    }
    let rest = value.strip_prefix(exe)?;
    (rest.is_empty() || rest.starts_with(' ')).then(|| format!("\"{exe}\"{rest}"))
}

/// Quotes the executable path in this app's `Run` value, in the user's and
/// the machine's key. A missing value or a key that cannot be opened for
/// writing is left alone.
#[cfg(windows)]
pub fn quote_run_entry(app_name: &str) -> Result<(), String> {
    use windows_registry::{CURRENT_USER, LOCAL_MACHINE};

    const RUN_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
    let exe = std::env::current_exe()
        .map_err(|error| format!("cannot resolve the app's path: {error}"))?
        .display()
        .to_string();
    for root in [CURRENT_USER, LOCAL_MACHINE] {
        quote_value(root, RUN_KEY, app_name, &exe)?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn quote_run_entry(_app_name: &str) -> Result<(), String> {
    Ok(())
}

/// Rewrites the string value `name` under `root\path` when it starts with
/// the unquoted `exe`. True when the value was rewritten.
#[cfg(windows)]
fn quote_value(
    root: &windows_registry::Key,
    path: &str,
    name: &str,
    exe: &str,
) -> Result<bool, String> {
    let Ok(key) = root.options().read().write().open(path) else {
        return Ok(false);
    };
    let Ok(value) = key.get_string(name) else {
        return Ok(false);
    };
    let Some(quoted) = quoted_run_command(&value, exe) else {
        return Ok(false);
    };
    key.set_string(name, &quoted)
        .map_err(|error| format!("cannot update the Run entry: {error}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = r"C:\Users\Jane Doe\AppData\Local\Wardrobe\wardrobe-desktop.exe";

    #[test]
    fn quotes_only_this_apps_unquoted_path() {
        assert_eq!(
            quoted_run_command(&format!("{EXE} --hidden"), EXE),
            Some(format!("\"{EXE}\" --hidden"))
        );
        assert_eq!(quoted_run_command(EXE, EXE), Some(format!("\"{EXE}\"")));
        // auto-launch writes a trailing space when there are no arguments.
        assert_eq!(
            quoted_run_command(&format!("{EXE} "), EXE),
            Some(format!("\"{EXE}\" "))
        );
        let quoted = format!("\"{EXE}\" --hidden");
        assert_eq!(quoted_run_command(&quoted, EXE), None);
        let longer = format!("{EXE}.bak --hidden");
        assert_eq!(quoted_run_command(&longer, EXE), None);
        let other = r"C:\Other\app.exe --hidden";
        assert_eq!(quoted_run_command(other, EXE), None);
        assert_eq!(quoted_run_command("anything", ""), None);
    }

    /// Against a scratch key of its own under HKCU, never the real `Run` key.
    #[cfg(windows)]
    #[test]
    fn rewrites_the_registry_value_once() {
        use windows_registry::CURRENT_USER;

        /// Removes the scratch key even when an assertion fails.
        struct Scratch(String);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = CURRENT_USER.remove_tree(&self.0);
            }
        }

        let scratch = Scratch(format!(
            r"Software\WardrobeDesktopTest-{}",
            std::process::id()
        ));
        let path = scratch.0.as_str();
        let key = CURRENT_USER.create(path).unwrap();
        let other = r"C:\Other\app.exe --hidden";
        key.set_string("Wardrobe", format!("{EXE} --hidden"))
            .unwrap();
        key.set_string("Other", other).unwrap();

        let quote = |path: &str, name: &str| quote_value(CURRENT_USER, path, name, EXE);
        assert_eq!(quote(path, "Wardrobe"), Ok(true));
        assert_eq!(
            key.get_string("Wardrobe").unwrap(),
            format!("\"{EXE}\" --hidden")
        );
        // Already quoted, another program's value, a missing value or key.
        assert_eq!(quote(path, "Wardrobe"), Ok(false));
        assert_eq!(quote(path, "Other"), Ok(false));
        assert_eq!(key.get_string("Other").unwrap(), other);
        assert_eq!(quote(path, "Missing"), Ok(false));
        assert_eq!(quote(&format!(r"{path}\missing"), "Wardrobe"), Ok(false));
    }
}
