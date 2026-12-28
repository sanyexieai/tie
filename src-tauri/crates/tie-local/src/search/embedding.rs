//! In-process CPU embeddings. No model downloads, service calls or page text on disk.
use super::tokenizer::{normalize, tokenize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

const DIM: usize = 512;
const CONCEPTS: &str = include_str!("concepts.txt");
const STOP: &str = "a an and are as at be by for from how i in is it of on or the to what where which with do can my please 如何 怎么 怎样 什么 为何 为什么 请问 可以 需要 一个 哪些 哪儿 哪里 是否 的 是 了 吗 呢 我 想 要";

pub(super) struct Model {
    pub key: String,
    pub dim: usize,
    table: HashMap<String, Vec<f32>>,
    concepts: HashMap<String, usize>,
}

pub(super) fn unit(v: &mut [f32]) -> bool {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= f32::EPSILON {
        return false;
    }
    for x in v {
        *x /= norm;
    }
    true
}

impl Model {
    pub fn configured() -> Option<Arc<Self>> {
        static BUILTIN: OnceLock<Arc<Model>> = OnceLock::new();
        static CUSTOM: Mutex<Option<Arc<Model>>> = Mutex::new(None);
        let Some(path) = std::env::var_os("TIE_EMBEDDING_MODEL") else {
            return Some(BUILTIN.get_or_init(|| Arc::new(Self::builtin())).clone());
        };
        if path == "off" {
            return None;
        }
        let path = Path::new(&path);
        if !path.is_absolute() {
            return None;
        }
        let meta = path.metadata().ok()?;
        if !meta.is_file() {
            return None;
        }
        let key =
            format!("vec-v1-{:x}", Sha256::digest(format!("{path:?}:{}:{:?}", meta.len(), meta.modified().ok()?)));
        let mut cache = CUSTOM.lock().ok()?;
        if let Some(model) = cache.as_ref().filter(|m| m.key == key) {
            return Some(model.clone());
        }
        let file = std::fs::File::open(path).ok()?;
        let model = Arc::new(Self::read(BufReader::new(file), key)?);
        *cache = Some(model.clone());
        Some(model)
    }

    fn builtin() -> Self {
        let mut concepts = HashMap::new();
        for (i, line) in CONCEPTS.lines().enumerate() {
            assert!(i < 128);
            for word in line.split_whitespace() {
                concepts.insert(word.to_owned(), i);
            }
        }
        Self { key: format!("tie-cpu-v2-{:x}", Sha256::digest(CONCEPTS)), dim: DIM, table: HashMap::new(), concepts }
    }

    // Standard word2vec text format: count, dimension, then token + weights.
    fn read(reader: impl BufRead, key: String) -> Option<Self> {
        let mut lines = reader.lines();
        let header = lines.next()?.ok()?;
        let (rows, dim) = header.trim().split_once(' ')?;
        let rows = rows.parse::<usize>().ok()?;
        let dim = dim.trim().parse::<usize>().ok()?;
        if !(1..=4096).contains(&dim) || rows == 0 || rows > 100_000_000 / dim {
            return None;
        }
        let mut table = HashMap::new();
        for _ in 0..rows {
            let line = lines.next()?.ok()?;
            let mut fields = line.split_whitespace();
            let word = normalize(fields.next()?);
            let mut weights = fields.map(str::parse::<f32>).collect::<Result<Vec<_>, _>>().ok()?;
            if weights.len() != dim || !weights.iter().all(|x| x.is_finite()) {
                return None;
            }
            if unit(&mut weights) {
                table.insert(word, weights);
            }
        }
        if table.is_empty() {
            return None;
        }
        Some(Self { key, dim, table, concepts: HashMap::new() })
    }

    pub fn embed(&self, text: &str) -> Option<Vec<f32>> {
        let mut v = vec![0.; self.dim];
        let mut seen = HashSet::new();
        let mut concepts = HashSet::new();
        let mut tokens = tokenize(text).into_iter().map(|t| t.text).collect::<Vec<_>>();
        // Include longer CJK vocabulary items without relying on whitespace.
        let normalized = normalize(text);
        let mut run = String::new();
        for ch in normalized.chars().chain(std::iter::once(' ')) {
            if super::tokenizer::is_cjk(ch) {
                run.push(ch);
                continue;
            }
            if run.is_empty() {
                continue;
            }
            let mut part = run.as_str();
            while !part.is_empty() {
                let max_len = if self.table.is_empty() { 6 } else { 12 };
                for (i, c) in part.char_indices().take(max_len) {
                    if i == 0 && self.table.is_empty() {
                        continue;
                    }
                    let word = &part[..i + c.len_utf8()];
                    if self.concepts.contains_key(word) || self.table.contains_key(word) {
                        tokens.push(word.to_owned());
                    }
                }

                part = &part[part.chars().next()?.len_utf8()..];
            }
            run.clear();
        }
        static STOP_WORDS: OnceLock<HashSet<&'static str>> = OnceLock::new();
        let stops = STOP_WORDS.get_or_init(|| STOP.split_whitespace().collect());
        for word in tokens {
            if stops.contains(word.as_str()) || !seen.insert(word.clone()) {
                continue;
            }
            if !self.table.is_empty() {
                if let Some(weights) = self.table.get(&word) {
                    for (out, x) in v.iter_mut().zip(weights) {
                        *out += x
                    }
                }
            } else if let Some(&i) = self.concepts.get(&word) {
                concepts.insert(i);
            } else {
                // Signed feature hashing, disjoint from concept dimensions.
                // Multiple projections avoid treating one collision as an exact match.
                let mut h = word.bytes().fold(2166136261u32, |a, b| (a ^ b as u32).wrapping_mul(16777619));
                for lane in 0..6 {
                    h ^= h << 13;
                    h ^= h >> 17;
                    h ^= h << 5;
                    v[128 + lane * 64 + (h as usize & 63)] += if h >> 31 == 0 { 1. } else { -1. };
                }
            }
        }
        if !concepts.is_empty() {
            unit(&mut v);
            for i in concepts {
                v[i] = 1.6;
            }
        }
        unit(&mut v).then_some(v)
    }

    pub fn threshold(&self) -> f32 {
        if self.table.is_empty() {
            0.38
        } else {
            0.55
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn learned_vectors_support_disjoint_vocabulary() {
        let m = Model::read(&b"3 2\npuppy 1 0\ndog 0.9 0.1\nfruit 0 1\n"[..], "fixture".into()).unwrap();
        let q = m.embed("puppy").unwrap();
        let score = |word| q.iter().zip(m.embed(word).unwrap()).map(|(x, y)| x * y).sum::<f32>();
        assert!(score("dog") > 0.99 && score("fruit") == 0.);
        assert!(m.embed("unknown").is_none());
        assert!(Model::read(&b"1 2\nbad NaN 0\n"[..], String::new()).is_none());
    }
}
