//! Shared, non-secret CLI environment prepared by the desktop app.

use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
};

const FILE_NAME: &str = "runtime-environment.json";

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeEnvironment {
    app_data: PathBuf,
    cli: Option<PathBuf>,
    search_path: Vec<PathBuf>,
    system_root: Option<OsString>,
}

/// The default location remains discoverable even when the desktop uses TIE_APP_DATA.
pub fn prepare(app_data: &Path, cli: Option<&Path>) -> Result<(), String> {
    prepare_at(
        &crate::backend_session::default_app_data_dir()?,
        app_data,
        cli,
    )
}

fn prepare_at(directory: &Path, app_data: &Path, cli: Option<&Path>) -> Result<(), String> {
    let previous = read_at(directory).ok().flatten().unwrap_or_default();
    let cli = cli.map(Path::to_path_buf).or(previous.cli);
    let mut search_path = cli
        .as_deref()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .into_iter()
        .collect::<Vec<_>>();
    for path in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        if !path.as_os_str().is_empty() && !search_path.contains(&path) {
            search_path.push(path);
        }
    }
    let environment = RuntimeEnvironment {
        app_data: app_data.to_path_buf(),
        cli,
        search_path,
        system_root: std::env::var_os("SystemRoot").or_else(|| std::env::var_os("SYSTEMROOT")),
    };
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let body = serde_json::to_vec_pretty(&environment).map_err(|error| error.to_string())?;
    fs::write(directory.join(FILE_NAME), body).map_err(|error| error.to_string())
}

fn read_at(directory: &Path) -> Result<Option<RuntimeEnvironment>, String> {
    match fs::read(directory.join(FILE_NAME)) {
        Ok(body) => serde_json::from_slice(&body)
            .map(Some)
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// Called only at CLI startup, before any threads or transports are created.
pub fn load() -> Result<(), String> {
    let Some(environment) = read_at(&crate::backend_session::default_app_data_dir()?)? else {
        return Ok(());
    };
    for (key, value) in environment.missing_values(&std::env::vars_os().collect())? {
        std::env::set_var(key, value);
    }
    Ok(())
}

impl RuntimeEnvironment {
    fn missing_values(
        &self,
        current: &BTreeMap<OsString, OsString>,
    ) -> Result<BTreeMap<OsString, OsString>, String> {
        let mut values = BTreeMap::new();
        for (key, value) in [
            ("TIE_APP_DATA", Some(self.app_data.as_os_str())),
            ("TIE_CLI", self.cli.as_deref().map(Path::as_os_str)),
            ("SystemRoot", self.system_root.as_deref()),
        ] {
            // Windows environment names are case-insensitive.
            if !current.keys().any(|existing| {
                if cfg!(windows) {
                    existing.to_string_lossy().eq_ignore_ascii_case(key)
                } else {
                    existing == key
                }
            }) {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    values.insert(OsString::from(key), value.to_os_string());
                }
            }
        }
        let path_key = current
            .keys()
            .find(|key| {
                if cfg!(windows) {
                    key.to_string_lossy().eq_ignore_ascii_case("PATH")
                } else {
                    *key == "PATH"
                }
            })
            .cloned()
            .unwrap_or_else(|| OsString::from("PATH"));
        let mut paths = current
            .get(&path_key)
            .map(|value| std::env::split_paths(value).collect::<Vec<_>>())
            .unwrap_or_default();
        for path in &self.search_path {
            if !paths.contains(path) {
                paths.push(path.clone());
            }
        }
        if !paths.is_empty() {
            let path = std::env::join_paths(paths).map_err(|error| error.to_string())?;
            if current.get(&path_key) != Some(&path) {
                values.insert(path_key, path);
            }
        }
        Ok(values)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prepared_environment_preserves_explicit_values_and_path_order() {
        let directory =
            std::env::temp_dir().join(format!("tie-runtime-environment-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        let app_data = directory.join("custom-app-data");
        let cli = directory.join("bin").join("tie-cli");
        prepare_at(&directory, &app_data, Some(&cli)).unwrap();
        prepare_at(&directory, &app_data, None).unwrap();
        let environment = read_at(&directory).unwrap().unwrap();
        assert_eq!(environment.cli.as_deref(), Some(cli.as_path()));
        let explicit_app_data = OsString::from("explicit-app-data");
        let explicit_cli = OsString::from("explicit-cli");
        let explicit_path = directory.join("explicit-bin");
        let current = BTreeMap::from([
            (OsString::from("TIE_APP_DATA"), explicit_app_data),
            (OsString::from("TIE_CLI"), explicit_cli),
            (
                OsString::from("PATH"),
                std::env::join_paths([&explicit_path]).unwrap(),
            ),
        ]);
        let values = environment.missing_values(&current).unwrap();
        assert!(!values.contains_key(&OsString::from("TIE_APP_DATA")));
        assert!(!values.contains_key(&OsString::from("TIE_CLI")));
        let paths =
            std::env::split_paths(values.get(&OsString::from("PATH")).unwrap()).collect::<Vec<_>>();
        assert_eq!(paths.first(), Some(&explicit_path));
        assert!(paths.contains(&cli.parent().unwrap().to_path_buf()));
        let defaults = environment.missing_values(&BTreeMap::new()).unwrap();
        assert_eq!(
            defaults.get(&OsString::from("TIE_APP_DATA")),
            Some(&app_data.into_os_string())
        );
        assert!(defaults
            .keys()
            .all(|key| ["TIE_APP_DATA", "TIE_CLI", "PATH", "SystemRoot"]
                .iter()
                .any(|allowed| key == allowed)));
        fs::remove_dir_all(directory).unwrap();
    }
}
