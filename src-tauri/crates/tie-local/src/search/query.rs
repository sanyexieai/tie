//! Query syntax: words, `"phrase"`, `-exclude`, `tag:name` / `#name`.

use super::tokenizer::normalize;

#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct ParsedQuery {
    pub terms: Vec<String>,
    pub phrases: Vec<String>,
    pub excludes: Vec<String>,
    pub tags: Vec<String>,
}

impl ParsedQuery {
    pub fn has_text(&self) -> bool {
        !self.terms.is_empty() || !self.phrases.is_empty()
    }

    /// Positive words and phrases, used for snippets.
    pub fn positive(&self) -> Vec<String> {
        self.phrases.iter().chain(&self.terms).cloned().collect()
    }

    /// Positive text as typed (normalized), compared against titles.
    pub fn text(&self) -> String {
        self.terms.iter().chain(&self.phrases).cloned().collect::<Vec<_>>().join(" ")
    }
}

fn closing_quote(open: char) -> Option<char> {
    match open {
        '"' => Some('"'),
        '“' => Some('”'),
        '「' => Some('」'),
        _ => None,
    }
}

pub(crate) fn parse_query(raw: &str) -> ParsedQuery {
    let mut parsed = ParsedQuery::default();
    let chars: Vec<char> = raw.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if chars[index].is_whitespace() {
            index += 1;
            continue;
        }
        let negate = chars[index] == '-'
            && chars.get(index + 1).is_some_and(|next| !next.is_whitespace());
        if negate {
            index += 1;
        }
        let quoted = closing_quote(chars[index]);
        let (text, is_phrase) = match quoted {
            Some(close) => {
                let start = index + 1;
                let end = chars[start..].iter().position(|item| *item == close).map_or(chars.len(), |offset| start + offset);
                index = end + 1;
                (chars[start..end].iter().collect::<String>(), true)
            }
            None => {
                let start = index;
                while index < chars.len() && !chars[index].is_whitespace() {
                    index += 1;
                }
                (chars[start..index].iter().collect::<String>(), false)
            }
        };
        let text = normalize(&text);
        if text.is_empty() {
            continue;
        }
        if negate {
            parsed.excludes.push(text);
        } else if is_phrase {
            parsed.phrases.push(text);
        } else if let Some(tag) = text.strip_prefix("tag:").or_else(|| text.strip_prefix('#')).filter(|tag| !tag.is_empty()) {
            parsed.tags.push(tag.to_owned());
        } else {
            parsed.terms.push(text);
        }
    }
    parsed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_words_phrases_excludes_and_tags() {
        let parsed = parse_query(r#"Rust  "所有权 转移" -draft -"old note" tag:Memory #ADR c-sharp"#);
        assert_eq!(parsed.terms, ["rust", "c-sharp"]);
        assert_eq!(parsed.phrases, ["所有权 转移"]);
        assert_eq!(parsed.excludes, ["draft", "old note"]);
        assert_eq!(parsed.tags, ["memory", "adr"]);
        assert_eq!(parsed.text(), "rust c-sharp 所有权 转移");
    }

    #[test]
    fn lone_symbols_and_unclosed_quotes_are_tolerated() {
        let parsed = parse_query("- “未闭合 tag: #");
        assert_eq!(parsed.terms, ["-"]);
        assert_eq!(parsed.phrases, ["未闭合 tag: #"]);
    }
}
