//! Which of a batch of paths are online-only cloud files: an iCloud "dataless" file on macOS, a
//! OneDrive Files On-Demand (cloud files) placeholder on Windows. Reading such a file makes the sync
//! client download it, so the indexer asks here first and skips the ones flagged.
//!
//! Metadata only, and the file itself is never opened:
//!   * macOS: `lstat` and the `SF_DATALESS` bit of `st_flags`.
//!   * Windows: the attributes the parent directory's listing reports for the name. A directory
//!     listing is the one place `FILE_ATTRIBUTE_RECALL_ON_OPEN` is visible, and it is the read that
//!     cannot recall a file, because nothing is opened.
//!   * elsewhere: no such state exists, and no system call is made.
//!
//! A path that cannot be examined (gone, unreadable parent, a name the listing does not hold) is
//! reported as not a placeholder: the caller's own read then meets the real error, as before.

use napi_derive::napi;

/// `SF_DATALESS` (`<sys/stat.h>`): the file's content is not on this volume.
pub const SF_DATALESS: u32 = 0x4000_0000;

/// `FILE_ATTRIBUTE_OFFLINE`: the data is not immediately available.
pub const FILE_ATTRIBUTE_OFFLINE: u32 = 0x0000_1000;
/// `FILE_ATTRIBUTE_RECALL_ON_OPEN`: the item has no local representation at all.
pub const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x0004_0000;
/// `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS`: reading the content fetches it from the remote store.
pub const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;

const WINDOWS_PLACEHOLDER_BITS: u32 =
    FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

/// True when a macOS `st_flags` word marks a dataless file.
pub fn is_dataless(st_flags: u32) -> bool {
    st_flags & SF_DATALESS != 0
}

/// True when a Windows `dwFileAttributes` word marks a file whose content must be recalled.
pub fn is_recall_placeholder(attributes: u32) -> bool {
    attributes & WINDOWS_PLACEHOLDER_BITS != 0
}

/// True on a binary that exports `cloudPlaceholders`; absent on an older one and on the JS fallback.
#[napi]
pub const CLOUD_PLACEHOLDER_DETECTION: bool = true;

/// One flag per path, in order: true for an online-only cloud placeholder. One call for a whole
/// walk; reads metadata only and opens none of the files.
#[napi]
pub fn cloud_placeholders(paths: Vec<String>) -> Vec<bool> {
    cloud_placeholders_core(&paths)
}

/// The batch behind `cloud_placeholders`, callable from the crate's own tests.
pub fn cloud_placeholders_core(paths: &[String]) -> Vec<bool> {
    platform::flags(paths)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::os::macos::fs::MetadataExt;

    pub fn flags(paths: &[String]) -> Vec<bool> {
        paths
            .iter()
            .map(|p| {
                std::fs::symlink_metadata(p)
                    .map(|m| super::is_dataless(m.st_flags()))
                    .unwrap_or(false)
            })
            .collect()
    }
}

#[cfg(windows)]
mod platform {
    use std::collections::HashMap;
    use std::ffi::OsString;
    use std::os::windows::fs::MetadataExt;
    use std::path::{Path, PathBuf};

    /// Lists each parent directory once and reads the attributes its entries carry.
    /// `DirEntry::metadata` on Windows is the listing's own record: no further system call.
    pub fn flags(paths: &[String]) -> Vec<bool> {
        let mut by_parent: HashMap<PathBuf, HashMap<OsString, Vec<usize>>> = HashMap::new();
        for (i, p) in paths.iter().enumerate() {
            let path = Path::new(p);
            if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
                by_parent
                    .entry(parent.to_path_buf())
                    .or_default()
                    .entry(name.to_os_string())
                    .or_default()
                    .push(i);
            }
        }
        let mut out = vec![false; paths.len()];
        for (parent, mut wanted) in by_parent {
            let Ok(listing) = std::fs::read_dir(&parent) else {
                continue;
            };
            for entry in listing.flatten() {
                let Some(indexes) = wanted.remove(&entry.file_name()) else {
                    continue;
                };
                let flagged = entry
                    .metadata()
                    .map(|m| super::is_recall_placeholder(m.file_attributes()))
                    .unwrap_or(false);
                for i in indexes {
                    out[i] = flagged;
                }
                if wanted.is_empty() {
                    break;
                }
            }
        }
        out
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    pub fn flags(paths: &[String]) -> Vec<bool> {
        vec![false; paths.len()]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sf_dataless_is_the_only_macos_signal() {
        assert!(is_dataless(0x4000_0000));
        assert!(is_dataless(0x4000_0020)); // dataless and compressed
        assert!(!is_dataless(0));
        assert!(!is_dataless(0x0000_0020)); // UF_COMPRESSED alone
        assert!(!is_dataless(0x0000_8000)); // UF_HIDDEN alone
    }

    #[test]
    fn each_windows_recall_bit_marks_a_placeholder() {
        assert!(is_recall_placeholder(0x0040_0000));
        assert!(is_recall_placeholder(0x0004_0000));
        assert!(is_recall_placeholder(0x0000_1000));
        // A OneDrive online-only file as a directory listing reports it:
        // recall-on-data-access | offline | reparse point | sparse | archive.
        assert!(is_recall_placeholder(0x0040_1620));
    }

    #[test]
    fn a_hydrated_or_pinned_file_is_not_a_placeholder() {
        assert!(!is_recall_placeholder(0x0000_0020)); // archive
        assert!(!is_recall_placeholder(0x0000_0420)); // archive | reparse point (hydrated)
        assert!(!is_recall_placeholder(0x0008_0020)); // archive | pinned ("always keep")
        assert!(!is_recall_placeholder(0x0010_0020)); // archive | unpinned, content still local
        assert!(!is_recall_placeholder(0x0000_0010)); // directory
    }

    #[test]
    fn an_empty_batch_is_an_empty_answer() {
        assert!(cloud_placeholders_core(&[]).is_empty());
    }

    #[test]
    fn local_files_and_missing_paths_are_not_placeholders_and_order_is_kept() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("rtc-placeholder-{}", std::process::id()));
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let a = dir.join("a.md");
        let b = sub.join("b.md");
        std::fs::write(&a, b"# a\n").unwrap();
        std::fs::write(&b, b"# b\n").unwrap();
        let paths: Vec<String> = [
            a.clone(),
            dir.join("missing.md"),
            b.clone(),
            a.clone(),
            dir.join("no-such-dir").join("c.md"),
        ]
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
        assert_eq!(cloud_placeholders_core(&paths), vec![false; 5]);
        // Detection is a metadata read: the files are untouched and still readable afterwards.
        assert_eq!(std::fs::read(&a).unwrap(), b"# a\n");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
