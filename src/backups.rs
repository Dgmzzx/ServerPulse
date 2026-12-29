use std::{
    io::{ErrorKind, SeekFrom},
    path::PathBuf,
};

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const TAIL_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BackupStatus {
    Ok,
    Error,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BackupEntry {
    pub timestamp: String,
    pub status: BackupStatus,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BackupResponse {
    pub available: bool,
    pub entries: Vec<BackupEntry>,
    pub last: Option<BackupEntry>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BackupReader {
    path: PathBuf,
    max_entries: usize,
    tail_bytes: u64,
}

impl BackupReader {
    pub fn new(path: PathBuf, max_entries: usize) -> Self {
        Self {
            path,
            max_entries: max_entries.max(1),
            tail_bytes: TAIL_BYTES,
        }
    }

    pub async fn read(&self) -> BackupResponse {
        match self.read_entries().await {
            Ok(entries) => {
                let last = entries.first().cloned();
                BackupResponse {
                    available: true,
                    entries,
                    last,
                    error: None,
                }
            }
            Err(error) => {
                tracing::debug!(path = %self.path.display(), %error, "No se pudo leer el log de backups");
                let message = if error.kind() == ErrorKind::NotFound {
                    "No se encontró el archivo de backups."
                } else {
                    "No se pudo leer el archivo de backups."
                };
                BackupResponse {
                    available: false,
                    entries: Vec::new(),
                    last: None,
                    error: Some(message.to_owned()),
                }
            }
        }
    }

    async fn read_entries(&self) -> std::io::Result<Vec<BackupEntry>> {
        let mut file = tokio::fs::File::open(&self.path).await?;
        let length = file.metadata().await?.len();
        let start = length.saturating_sub(self.tail_bytes);
        if start > 0 {
            file.seek(SeekFrom::Start(start)).await?;
        }

        let mut buffer = Vec::new();
        let mut limited = file.take(self.tail_bytes);
        limited.read_to_end(&mut buffer).await?;

        Ok(extract_entries(
            &String::from_utf8_lossy(&buffer),
            self.max_entries,
            start > 0,
        ))
    }
}

fn extract_entries(text: &str, max_entries: usize, skip_first_line: bool) -> Vec<BackupEntry> {
    let mut lines = text.split('\n');
    if skip_first_line {
        lines.next();
    }

    let mut entries: Vec<BackupEntry> = lines.filter_map(parse_backup_line).collect();
    if entries.len() > max_entries {
        let excess = entries.len() - max_entries;
        entries.drain(..excess);
    }
    entries.reverse();
    entries
}

pub fn parse_backup_line(line: &str) -> Option<BackupEntry> {
    let line = line.trim_end_matches('\r').trim();
    if line.len() < 24 {
        return None;
    }

    let bytes = line.as_bytes();
    if !valid_timestamp(bytes) {
        return None;
    }

    // The first 19 bytes are ASCII, so these slices are always on char boundaries.
    let timestamp = &line[..19];
    let rest = line[19..].strip_prefix(' ')?;
    let rest = rest.strip_prefix('[')?;
    let (status_raw, after) = rest.split_once(']')?;
    let status = match status_raw {
        "OK" => BackupStatus::Ok,
        "ERROR" => BackupStatus::Error,
        _ => return None,
    };

    Some(BackupEntry {
        timestamp: timestamp.to_owned(),
        status,
        message: after.trim().to_owned(),
    })
}

fn valid_timestamp(bytes: &[u8]) -> bool {
    let digit = |index: usize| bytes[index].is_ascii_digit();
    (0..4).all(digit)
        && bytes[4] == b'-'
        && digit(5)
        && digit(6)
        && bytes[7] == b'-'
        && digit(8)
        && digit(9)
        && bytes[10] == b' '
        && digit(11)
        && digit(12)
        && bytes[13] == b':'
        && digit(14)
        && digit(15)
        && bytes[16] == b':'
        && digit(17)
        && digit(18)
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    #[test]
    fn parses_ok_and_error_lines() {
        let ok = parse_backup_line("2026-12-29 03:00:01 [OK] Backup completado (12.4 GiB).\r")
            .expect("valid ok line");
        assert_eq!(ok.timestamp, "2026-12-29 03:00:01");
        assert_eq!(ok.status, BackupStatus::Ok);
        assert_eq!(ok.message, "Backup completado (12.4 GiB).");

        let error = parse_backup_line("2026-12-28 03:00:02 [ERROR] rsync falló: disco no montado")
            .expect("valid error line");
        assert_eq!(error.status, BackupStatus::Error);
        assert_eq!(error.message, "rsync falló: disco no montado");
    }

    #[test]
    fn rejects_malformed_lines() {
        let invalid = [
            "",
            "texto suelto",
            "2026-12-29 03:00:01 OK sin corchetes",
            "2026-12-29 03:00:01 [WARN] estado desconocido",
            "2026-12-29T03:00:01 [OK] separador incorrecto",
            "2026-13-99 03:00:01 [OK] fecha con forma válida",
            "2026-12-29 03:00:01 [OK]sin espacio",
        ];
        assert!(parse_backup_line(invalid[0]).is_none());
        assert!(parse_backup_line(invalid[1]).is_none());
        assert!(parse_backup_line(invalid[2]).is_none());
        assert!(parse_backup_line(invalid[3]).is_none());
        assert!(parse_backup_line(invalid[4]).is_none());
        assert!(parse_backup_line(invalid[5]).is_some());
        assert!(parse_backup_line(invalid[6]).is_some());
    }

    #[test]
    fn returns_newest_entries_first_and_respects_limit() {
        let log = concat!(
            "2026-12-26 03:00:00 [OK] viejo\n",
            "2026-12-27 03:00:00 [OK] medio\n",
            "2026-12-28 03:00:00 [ERROR] fallo\n",
            "2026-12-29 03:00:00 [OK] nuevo\n",
        );
        let entries = extract_entries(log, 2, false);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].message, "nuevo");
        assert_eq!(entries[1].message, "fallo");
    }

    #[test]
    fn drops_partial_first_line_when_tailing() {
        let log = "0 03:00:00 [OK] cortado\n2026-12-29 03:00:00 [OK] entero\n";
        let entries = extract_entries(log, 10, true);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message, "entero");
    }

    #[tokio::test]
    async fn reads_tail_of_file_and_reports_missing_files() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "serverpulse-backups-{}-{unique}.log",
            std::process::id()
        ));

        tokio::fs::write(
            &path,
            "2026-12-28 03:00:00 [ERROR] fallo\n2026-12-29 03:00:00 [OK] bien\n",
        )
        .await
        .expect("write fixture");

        let reader = BackupReader::new(path.clone(), 10);
        let response = reader.read().await;
        assert!(response.available);
        assert!(response.error.is_none());
        assert_eq!(response.entries.len(), 2);
        assert_eq!(response.last.expect("last").message, "bien");

        let _ = tokio::fs::remove_file(&path).await;
        let missing = BackupReader::new(path, 10).read().await;
        assert!(!missing.available);
        assert!(missing.entries.is_empty());
        assert!(missing.error.is_some());
    }
}
