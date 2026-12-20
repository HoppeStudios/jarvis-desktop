//! Content search is local and bounded even when a pattern never matches.
//! Glob remains a metadata walk. No search subprocess or persistent content index.
use super::{
    display_tool_path, grep_output, hashline, ignore_rules, resolve_tool_path_with_external,
    ContainedRoots, HashlineContext, ToolRoot, BUDGET_SEARCH, MAX_LINE_CHARS,
};
use serde_json::{json, Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const MIB: u64 = 1024 * 1024;
const FILE_LIMIT: u64 = 2 * MIB;
const READ_LIMIT: u64 = 32 * MIB;
const SEARCH_TIME: Duration = Duration::from_secs(8);

pub(super) struct Clock<'a> {
    progress: &'a oneshot::Sender<()>,
    deadline: Instant,
}
impl<'a> Clock<'a> {
    pub fn new(progress: &'a oneshot::Sender<()>) -> Self {
        Self {
            progress,
            deadline: Instant::now() + SEARCH_TIME,
        }
    }
    pub fn stopped(&self) -> bool {
        self.progress.is_closed() || Instant::now() >= self.deadline
    }
}

pub(super) struct Search<'a> {
    pub root: &'a Path,
    pub root_kind: ToolRoot,
    pub roots: &'a ContainedRoots,
    pub allow_external_paths: bool,
    pub hashline: Option<&'a HashlineContext<'a>>,
    pub regex: &'a regex::Regex,
    pub mode: &'a str,
    pub head_limit: usize,
    pub clock: Clock<'a>,
}

#[derive(Default)]
struct Skips {
    large: usize,
    examples: Vec<String>,
    unreadable: usize,
    exhausted: bool,
}

impl Skips {
    fn large(&mut self, path: &str) {
        self.large += 1;
        if self.examples.len() < 3 {
            self.examples.push(path.chars().take(180).collect());
        }
    }

    fn annotate(&self, out: &mut Value, limit: u64, read: u64, expired: bool) {
        let mut notes = Vec::new();
        if self.large > 0 {
            notes.push(format!(
                "Contents not searched in {} file(s) over {} MiB, including {}.",
                self.large,
                limit / MIB,
                self.examples.join(", ")
            ));
            out["skippedLargeFiles"] = json!(self.large);
        }
        if self.exhausted {
            notes.push("Reached the 32 MiB read budget. Narrow path or include.".into());
        }
        if expired {
            notes.push("Search stopped at the time limit. Narrow path or include.".into());
        }
        if self.unreadable > 0 {
            notes.push(format!(
                "Could not read {} file(s) completely.",
                self.unreadable
            ));
        }
        out["bytesRead"] = json!(read);
        if !notes.is_empty() {
            if let Some(previous) = out["notice"].as_str() {
                notes.push(previous.to_owned());
            }
            out["truncated"] = json!(true);
            out["notice"] = json!(notes.join(" "));
        }
    }
}

impl Search<'_> {
    pub fn run(self, files: Vec<PathBuf>, mut capped: bool, single: bool) -> Value {
        let limit = if single { READ_LIMIT } else { FILE_LIMIT };
        let mut skipped = Skips::default();
        let mut read = 0;
        let mut buf = Vec::new();
        let mut hits = Vec::new();
        let mut counts = Vec::new();
        let mut matched = Vec::new();
        let mut tags = Map::new();
        let (mut total, mut clipped, mut output) = (0, 0, 0);
        for path in files {
            if self.clock.stopped() {
                break;
            }
            if (if self.mode == "content" {
                hits.len()
            } else {
                matched.len()
            }) >= self.head_limit
            {
                capped = true;
                break;
            }
            let shown = display_tool_path(self.root_kind, self.root, &path);
            // Reject bulk files from metadata before opening, even for an explicit path.
            let Ok(meta) = path.symlink_metadata() else {
                skipped.unreadable += 1;
                continue;
            };
            if !meta.is_file() || ignore_rules::is_sensitive_path(&path) {
                continue;
            }
            if meta.len() > limit {
                skipped.large(&shown);
                continue;
            }
            if meta.len() > READ_LIMIT - read {
                skipped.exhausted = true;
                break;
            }
            let Ok((resolved, kind)) = resolve_tool_path_with_external(
                self.root,
                self.roots,
                &shown,
                self.allow_external_paths,
            ) else {
                skipped.unreadable += 1;
                continue;
            };
            if kind != self.root_kind || ignore_rules::is_sensitive_path(&resolved) {
                continue;
            }
            let Ok(file) = std::fs::File::open(&resolved) else {
                skipped.unreadable += 1;
                continue;
            };
            let Ok(opened) = file.metadata() else {
                skipped.unreadable += 1;
                continue;
            };
            if !opened.is_file() {
                continue;
            }
            let len = opened.len();
            if len > limit {
                skipped.large(&shown);
                continue;
            }
            if len > READ_LIMIT - read {
                skipped.exhausted = true;
                break;
            }
            // Bound growth races. Charge partial reads even on error. Use this same
            // snapshot for Edit tags rather than re-opening each match.
            buf.clear();
            let result = (&file).take(len).read_to_end(&mut buf);
            read += buf.len() as u64;
            if result.is_err()
                || buf.len() as u64 != len
                || file.metadata().map(|m| m.len()).ok() != Some(len)
            {
                skipped.unreadable += 1;
                continue;
            }
            if hashline::looks_binary_bytes(&buf) {
                continue;
            }
            let file = hashline::normalize_file(&buf);
            let mut seen = Vec::new();
            let mut n = 0;
            let mut done = false;
            for (i, line) in file.text.lines().enumerate() {
                if i % 256 == 0 && self.clock.stopped() {
                    done = true;
                    break;
                }
                if !self.regex.is_match(line) {
                    continue;
                }
                if self.mode == "content" {
                    let end = line
                        .char_indices()
                        .nth(MAX_LINE_CHARS)
                        .map_or(line.len(), |(j, _)| j);
                    output += shown.len() + end + 48;
                    if output > BUDGET_SEARCH.max_bytes {
                        capped = true;
                        done = true;
                        break;
                    }
                    clipped += usize::from(end < line.len());
                    hits.push(json!({"path": shown, "line": i+1, "text": &line[..end]}));
                    seen.push((i + 1) as u32);
                }
                n += 1;
                if self.mode == "filesWithMatches" {
                    break;
                }
                if self.mode == "content" && hits.len() >= self.head_limit {
                    capped = true;
                    done = true;
                    break;
                }
            }
            if done && self.mode == "count" {
                break;
            }
            if n > 0 {
                if self.mode != "content" {
                    output += shown.len() + 48;
                    if output > BUDGET_SEARCH.max_bytes {
                        capped = true;
                        break;
                    }
                }
                total += n;
                matched.push(shown.clone());
                if self.mode == "count" {
                    counts.push(json!({"path": shown, "count": n}));
                }
                let tag = hashline::record_grep_file(self.hashline, &resolved, &file, &seen);
                tags.insert(shown, json!(tag));
            }
            if done {
                break;
            }
        }
        let mut out = grep_output(self.mode, hits, counts, matched, total, clipped, capped);
        skipped.annotate(&mut out, limit, read, self.clock.stopped());
        hashline::attach_tags(out, tags)
    }
}
