//! Builds tantivy queries from a parsed query.

use super::query::ParsedQuery;
use super::tokenizer::{is_cjk, tokenize};
use tantivy::query::{
    BooleanQuery, BoostQuery, ConstScoreQuery, FuzzyTermQuery, Occur, PhraseQuery, Query,
    RegexQuery, TermQuery,
};
use tantivy::schema::{Field, IndexRecordOption, Term};
use tantivy::tokenizer::Token;

#[derive(Clone, Copy)]
pub(crate) struct Fields {
    pub path: Field,
    pub id: Field,
    pub tag: Field,
    pub deleted: Field,
    pub title: Field,
    pub tags: Field,
    pub headings: Field,
    pub body: Field,
}

impl Fields {
    fn weighted(&self) -> [(Field, f32); 4] {
        [(self.title, 4.0), (self.tags, 3.0), (self.headings, 2.0), (self.body, 1.0)]
    }
}

const PREFIX_WEIGHT: f32 = 0.3;
const FUZZY_WEIGHT: f32 = 0.2;

pub(crate) fn term(field: Field, text: &str) -> Box<dyn Query> {
    Box::new(TermQuery::new(Term::from_field_text(field, text), IndexRecordOption::WithFreqs))
}

fn field_query(field: Field, tokens: &[Token]) -> Option<Box<dyn Query>> {
    match tokens {
        [] => None,
        [single] => {
            let mut chars = single.text.chars();
            match (chars.next(), chars.next()) {
                (Some(character), None) if is_cjk(character) => {
                    let pattern = format!("{character}|{character}.|.{character}");
                    RegexQuery::from_pattern(&pattern, field).ok().map(|query| Box::new(query) as Box<dyn Query>)
                }
                _ => Some(term(field, &single.text)),
            }
        }
        many => Some(Box::new(PhraseQuery::new_with_offset(
            many.iter().map(|token| (token.position, Term::from_field_text(field, &token.text))).collect(),
        ))),
    }
}

/// One word or phrase, matched in any text field.
fn group(fields: &Fields, text: &str, expand: bool) -> Option<Box<dyn Query>> {
    let tokens = tokenize(text);
    let mut should: Vec<(Occur, Box<dyn Query>)> = Vec::new();
    for (field, weight) in fields.weighted() {
        if let Some(query) = field_query(field, &tokens) {
            should.push((Occur::Should, Box::new(BoostQuery::new(query, weight))));
        }
    }
    if should.is_empty() {
        return None;
    }
    if let [single] = tokens.as_slice() {
        let length = single.text.chars().count();
        let latin = !single.text.chars().any(is_cjk);
        if expand && latin && length >= 2 {
            for (field, weight) in fields.weighted() {
                if length == 2 && (field == fields.headings || field == fields.body) {
                    continue;
                }
                if let Ok(query) = RegexQuery::from_pattern(&format!("{}.+", single.text), field) {
                    should.push((Occur::Should, Box::new(BoostQuery::new(Box::new(query), weight * PREFIX_WEIGHT))));
                }
            }
        }
        if expand && latin && length >= 4 {
            let fuzzy = FuzzyTermQuery::new(Term::from_field_text(fields.title, &single.text), 1, true);
            should.push((Occur::Should, Box::new(BoostQuery::new(Box::new(fuzzy), 4.0 * FUZZY_WEIGHT))));
        }
    }
    Some(Box::new(BooleanQuery::new(should)))
}

/// `require_all`: every word must match (AND); otherwise any word (OR). Phrases are always required.
pub(crate) fn build(
    fields: &Fields,
    parsed: &ParsedQuery,
    filters: Vec<Box<dyn Query>>,
    require_all: bool,
) -> Option<Box<dyn Query>> {
    let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::new();
    let words: Vec<Box<dyn Query>> = parsed.terms.iter().filter_map(|text| group(fields, text, true)).collect();
    let phrases: Vec<Box<dyn Query>> = parsed.phrases.iter().filter_map(|text| group(fields, text, false)).collect();
    if words.is_empty() && phrases.is_empty() {
        return None;
    }
    if require_all {
        clauses.extend(words.into_iter().map(|query| (Occur::Must, query)));
    } else if !words.is_empty() {
        let any = words.into_iter().map(|query| (Occur::Should, query)).collect();
        clauses.push((Occur::Must, Box::new(BooleanQuery::new(any))));
    }
    clauses.extend(phrases.into_iter().map(|query| (Occur::Must, query)));
    for text in &parsed.excludes {
        if let Some(query) = group(fields, text, false) {
            clauses.push((Occur::MustNot, query));
        }
    }
    for filter in filters {
        clauses.push((Occur::Must, Box::new(ConstScoreQuery::new(filter, 0.0))));
    }
    Some(Box::new(BooleanQuery::new(clauses)))
}
