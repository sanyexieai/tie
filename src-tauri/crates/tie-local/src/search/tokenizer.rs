//! `tie` tokenizer: overlapping CJK bigrams plus lowercase alphanumeric words.
//!
//! Queries go through the same tokenizer and multi-token terms become phrase
//! queries, so any CJK substring of length ≥ 2 matches.

use tantivy::tokenizer::{Token, TokenStream, Tokenizer};

pub(crate) const TOKENIZER: &str = "tie";

pub(crate) fn is_cjk(character: char) -> bool {
    matches!(character as u32,
        0x3040..=0x30FF       // Hiragana, Katakana
        | 0x3400..=0x4DBF     // CJK Extension A
        | 0x4E00..=0x9FFF     // CJK Unified Ideographs
        | 0xF900..=0xFAFF     // CJK Compatibility Ideographs
        | 0xAC00..=0xD7AF     // Hangul syllables
        | 0x20000..=0x2FA1F)  // CJK Extensions B+
}

/// Full-width ASCII folds to half-width; everything is lowercased.
pub(crate) fn fold_char(character: char) -> char {
    let code = character as u32;
    let folded = if (0xFF01..=0xFF5E).contains(&code) {
        char::from_u32(code - 0xFEE0).unwrap_or(character)
    } else if character == '\u{3000}' {
        ' '
    } else {
        character
    };
    folded.to_lowercase().next().unwrap_or(folded)
}

/// Lowercase, fold full-width, collapse whitespace.
pub(crate) fn normalize(text: &str) -> String {
    text.split_whitespace()
        .map(|word| word.chars().map(fold_char).collect::<String>())
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(PartialEq)]
enum Class {
    Cjk,
    Word,
    Separator,
}

fn classify(character: char) -> Class {
    let folded = fold_char(character);
    if is_cjk(folded) {
        Class::Cjk
    } else if folded.is_alphanumeric() {
        Class::Word
    } else {
        Class::Separator
    }
}

pub(crate) fn tokenize(text: &str) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut run: Vec<(usize, char)> = Vec::new();
    let mut run_class = Class::Separator;
    let flush = |run: &mut Vec<(usize, char)>, class: &Class, tokens: &mut Vec<Token>| {
        if run.is_empty() {
            return;
        }
        let end_of = |index: usize| run[index].0 + run[index].1.len_utf8();
        match class {
            Class::Word => {
                tokens.push(Token {
                    offset_from: run[0].0,
                    offset_to: end_of(run.len() - 1),
                    position: tokens.len(),
                    text: run.iter().map(|(_, character)| fold_char(*character)).collect(),
                    position_length: 1,
                });
            }
            Class::Cjk if run.len() == 1 => {
                tokens.push(Token {
                    offset_from: run[0].0,
                    offset_to: end_of(0),
                    position: tokens.len(),
                    text: fold_char(run[0].1).to_string(),
                    position_length: 1,
                });
            }
            Class::Cjk => {
                for index in 0..run.len() - 1 {
                    tokens.push(Token {
                        offset_from: run[index].0,
                        offset_to: end_of(index + 1),
                        position: tokens.len(),
                        text: [fold_char(run[index].1), fold_char(run[index + 1].1)].iter().collect(),
                        position_length: 1,
                    });
                }
            }
            Class::Separator => {}
        }
        run.clear();
    };
    for (offset, character) in text.char_indices() {
        let class = classify(character);
        if class != run_class {
            flush(&mut run, &run_class, &mut tokens);
            run_class = class;
        }
        if run_class != Class::Separator {
            run.push((offset, character));
        }
    }
    flush(&mut run, &run_class, &mut tokens);
    tokens
}

#[derive(Clone, Default)]
pub(crate) struct TieTokenizer;

pub(crate) struct TieTokenStream {
    tokens: Vec<Token>,
    cursor: usize,
}

impl Tokenizer for TieTokenizer {
    type TokenStream<'a> = TieTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> TieTokenStream {
        TieTokenStream { tokens: tokenize(text), cursor: 0 }
    }
}

impl TokenStream for TieTokenStream {
    fn advance(&mut self) -> bool {
        if self.cursor < self.tokens.len() {
            self.cursor += 1;
            true
        } else {
            false
        }
    }

    fn token(&self) -> &Token {
        &self.tokens[self.cursor - 1]
    }

    fn token_mut(&mut self) -> &mut Token {
        &mut self.tokens[self.cursor - 1]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(text: &str) -> Vec<String> {
        tokenize(text).into_iter().map(|token| token.text).collect()
    }

    #[test]
    fn splits_cjk_into_bigrams_and_words_lowercase() {
        assert_eq!(texts("Rust 所有权"), ["rust", "所有", "有权"]);
        assert_eq!(texts("权"), ["权"]);
        assert_eq!(texts("search_scoped(v2)"), ["search", "scoped", "v2"]);
        assert_eq!(texts("ＡＢＣ数据库"), ["abc", "数据", "据库"]);
        assert_eq!(texts("我的Tie笔记"), ["我的", "tie", "笔记"]);
        assert!(texts("—— ， 。").is_empty());
    }

    #[test]
    fn positions_are_sequential_and_offsets_cover_source() {
        let source = "a所有权b";
        let tokens = tokenize(source);
        assert_eq!(tokens.iter().map(|token| token.position).collect::<Vec<_>>(), [0, 1, 2, 3]);
        assert_eq!(&source[tokens[1].offset_from..tokens[1].offset_to], "所有");
    }

    #[test]
    fn normalize_folds_width_case_and_spaces() {
        assert_eq!(normalize("  Ｒust\u{3000}所有权 "), "rust 所有权");
    }
}
