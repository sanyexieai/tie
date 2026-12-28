//! Hierarchical navigable small world graph, cosine distance over unit vectors.
//! SQLite owns the transaction, including reverse-edge cleanup on deletion.
use rusqlite::{params, Connection, OptionalExtension, Result};
use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::rc::Rc;

const M: usize = 12;
const EF_BUILD: usize = 64;
const EF_SEARCH: usize = 80;
type Id = i64;

#[derive(Clone, Copy, PartialEq, Debug)]
struct Hit(f32, Id);
impl Eq for Hit {}
impl Ord for Hit {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.total_cmp(&other.0).then(self.1.cmp(&other.1))
    }
}
impl PartialOrd for Hit {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub(super) struct Graph<'a> {
    db: &'a Connection,
    dim: usize,
    vectors: HashMap<Id, Rc<[f32]>>,
    links: HashMap<(Id, i64), Vec<Id>>,
}

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

impl<'a> Graph<'a> {
    pub fn new(db: &'a Connection, dim: usize) -> Self {
        Self { db, dim, vectors: HashMap::new(), links: HashMap::new() }
    }
    fn vector(&mut self, id: Id) -> Result<Rc<[f32]>> {
        if let Some(v) = self.vectors.get(&id) {
            return Ok(v.clone());
        }
        let bytes: Vec<u8> =
            self.db.prepare_cached("SELECT vector FROM nodes WHERE id=?")?.query_row([id], |r| r.get(0))?;
        if bytes.len() != self.dim * 4 {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let v: Rc<[f32]> = bytes.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        if !(0.99..=1.01).contains(&dot(&v, &v)) {
            return Err(rusqlite::Error::InvalidQuery);
        }
        self.vectors.insert(id, v.clone());
        Ok(v)
    }

    fn neighbors(&mut self, id: Id, level: i64) -> Result<Vec<Id>> {
        if let Some(n) = self.links.get(&(id, level)) {
            return Ok(n.clone());
        }
        let n = self
            .db
            .prepare_cached("SELECT dst FROM edges WHERE src=? AND layer=?")?
            .query_map([id, level], |r| r.get(0))?
            .collect::<Result<Vec<_>>>()?;
        self.links.insert((id, level), n.clone());
        Ok(n)
    }

    fn entry(&self) -> Result<Option<(Id, i64)>> {
        self.db
            .query_row("SELECT id,level FROM nodes ORDER BY level DESC,id LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
    }

    // Best-first exploration with a bounded heap of the ef closest vertices.
    fn layer(&mut self, q: &[f32], start: Id, level: i64, ef: usize) -> Result<Vec<Hit>> {
        let seed = Hit(dot(q, &self.vector(start)?), start);
        let mut frontier = BinaryHeap::from([seed]);
        let mut best = BinaryHeap::from([Reverse(seed)]);
        let mut seen = HashSet::from([start]);
        while let Some(Hit(score, id)) = frontier.pop() {
            let Reverse(Hit(worst, _)) = *best.peek().unwrap();
            if best.len() == ef && score < worst {
                break;
            }
            for next in self.neighbors(id, level)? {
                if !seen.insert(next) {
                    continue;
                }
                let hit = Hit(dot(q, &self.vector(next)?), next);
                if best.len() < ef || hit > best.peek().unwrap().0 {
                    frontier.push(hit);
                    best.push(Reverse(hit));
                    if best.len() > ef {
                        best.pop();
                    }
                }
            }
        }
        Ok(best.into_sorted_vec().into_iter().map(|r| r.0).collect())
    }

    // Keep geographically diverse neighbors so dense clusters retain bridges.
    fn select(&mut self, hits: &[Hit], limit: usize) -> Result<Vec<Id>> {
        let mut chosen = Vec::new();
        let mut deferred = Vec::new();
        for &Hit(score, id) in hits {
            let v = self.vector(id)?;
            let mut close = false;
            for &peer in &chosen {
                if dot(&v, &self.vector(peer)?) > score {
                    close = true;
                    break;
                }
            }
            if close {
                deferred.push(id)
            } else {
                chosen.push(id)
            }
            if chosen.len() == limit {
                break;
            }
        }
        chosen.extend(deferred.into_iter().take(limit - chosen.len()));
        Ok(chosen)
    }

    fn connect(&mut self, src: Id, level: i64, dst: Id) -> Result<()> {
        let mut neighbors = self.neighbors(src, level)?;
        if neighbors.contains(&dst) {
            return Ok(());
        }
        let limit = if level == 0 { 2 * M } else { M };
        if neighbors.len() >= limit {
            let v = self.vector(src)?;
            // Diversification is applied at insertion. For reverse links only
            // replace the weakest neighbor, avoiding quadratic work on hubs.
            let mut worst = Hit(dot(&v, &self.vector(dst)?), dst);
            for &id in &neighbors {
                worst = worst.min(Hit(dot(&v, &self.vector(id)?), id));
            }
            if worst.1 == dst {
                return Ok(());
            }
            self.db
                .prepare_cached("DELETE FROM edges WHERE src=? AND layer=? AND dst=?")?
                .execute([src, level, worst.1])?;
            neighbors.retain(|&old| old != worst.1);
        }
        neighbors.push(dst);
        self.db.prepare_cached("INSERT INTO edges VALUES(?,?,?)")?.execute([src, level, dst])?;
        self.links.insert((src, level), neighbors);
        Ok(())
    }

    pub fn insert(&mut self, page: &str, offset: usize, vector: Vec<f32>) -> Result<()> {
        use sha2::{Digest, Sha256};
        let hash = Sha256::digest(format!("{page}:{offset}"));
        let level = (hash.iter().take(12).take_while(|&&byte| byte < 21).count()) as i64;
        let entry = self.entry()?;
        let bytes = vector.iter().flat_map(|x| x.to_le_bytes()).collect::<Vec<_>>();
        self.db.prepare_cached("INSERT INTO nodes(page,offset,level,vector) VALUES(?,?,?,?)")?.execute(params![
            page,
            offset as i64,
            level,
            bytes
        ])?;
        let id = self.db.last_insert_rowid();
        let Some((mut start, top)) = entry else { return Ok(()) };
        for layer in (0..=top).rev() {
            let hits = self.layer(&vector, start, layer, if layer > level { 1 } else { EF_BUILD })?;
            start = hits[0].1;
            if layer <= level {
                for neighbor in self.select(&hits, M)? {
                    self.connect(id, layer, neighbor)?;
                    self.connect(neighbor, layer, id)?;
                }
            }
        }
        Ok(())
    }

    pub fn remove(&mut self, page: &str) -> Result<()> {
        let ids = self
            .db
            .prepare_cached("SELECT id FROM nodes WHERE page=?")?
            .query_map([page], |r| r.get::<_, Id>(0))?
            .collect::<Result<Vec<_>>>()?;
        for id in ids {
            let incoming = self
                .db
                .prepare_cached("SELECT src,layer FROM edges WHERE dst=?")?
                .query_map([id], |r| Ok((r.get::<_, Id>(0)?, r.get::<_, i64>(1)?)))?
                .collect::<Result<Vec<_>>>()?;
            let mut outgoing = HashMap::new();
            for &(_, layer) in &incoming {
                outgoing.entry(layer).or_insert(self.neighbors(id, layer)?);
            }
            self.db.execute("DELETE FROM nodes WHERE id=?", [id])?;
            self.vectors.remove(&id);
            self.links.retain(|&(src, _), _| src != id);
            for &(src, layer) in &incoming {
                self.links.remove(&(src, layer));
            }
            // Repair the hole with the closest surviving neighbor on each layer.
            for (src, layer) in incoming {
                let v = self.vector(src)?;
                let existing = self.neighbors(src, layer)?;
                let mut best = None;
                for &peer in &outgoing[&layer] {
                    if peer != src && !existing.contains(&peer) {
                        best = best.max(Some(Hit(dot(&v, &self.vector(peer)?), peer)));
                    }
                }
                if let Some(Hit(_, peer)) = best {
                    self.connect(src, layer, peer)?;
                    self.connect(peer, layer, src)?;
                }
            }
        }
        Ok(())
    }

    pub fn nearest(
        &mut self,
        q: &[f32],
        allowed: Option<&HashSet<&str>>,
        threshold: f32,
        limit: usize,
    ) -> Result<HashMap<String, (f32, usize)>> {
        let mut found = HashMap::new();
        if let Some(ids) = allowed.filter(|ids| ids.len() <= EF_SEARCH * 2) {
            self.exact_subset(q, ids, threshold, &mut found)?;
            return Ok(found);
        }
        let Some((mut start, top)) = self.entry()? else { return Ok(found) };
        for level in (1..=top).rev() {
            start = self.layer(q, start, level, 1)?[0].1;
        }
        let hits = self.layer(q, start, 0, EF_SEARCH)?;
        for Hit(score, id) in hits {
            if score < threshold {
                break;
            }
            let (page, offset): (String, usize) = self
                .db
                .prepare_cached("SELECT page,offset FROM nodes WHERE id=?")?
                .query_row([id], |r| Ok((r.get(0)?, r.get::<_, u32>(1)? as usize)))?;
            if allowed.is_none_or(|ids| ids.contains(page.as_str())) {
                found.entry(page).or_insert((score, offset));
            }
        }
        // Narrow views must not disappear behind out-of-scope nearest neighbors.
        if let Some(ids) = allowed.filter(|_| found.len() < limit) {
            self.exact_subset(q, ids, threshold, &mut found)?;
        }
        Ok(found)
    }

    fn exact_subset(
        &mut self,
        q: &[f32],
        ids: &HashSet<&str>,
        threshold: f32,
        found: &mut HashMap<String, (f32, usize)>,
    ) -> Result<()> {
        let mut stmt = self.db.prepare_cached("SELECT id,offset FROM nodes WHERE page=?")?;
        for &page in ids {
            let mut rows = stmt.query([page])?;
            while let Some(row) = rows.next()? {
                let score = dot(q, &self.vector(row.get(0)?)?);
                if score >= threshold {
                    let offset = row.get::<_, u32>(1)? as usize;
                    let best = found.entry(page.to_owned()).or_insert((score, offset));
                    if score > best.0 {
                        *best = (score, offset)
                    }
                }
            }
        }
        Ok(())
    }
}
