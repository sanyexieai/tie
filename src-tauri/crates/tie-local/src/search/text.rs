//! Markdown → indexable text, and snippet windows.

use super::tokenizer::fold_char;

pub(crate) struct PageText {
    pub headings: String,
    pub body: String,
    /// Headings and body in document order, single-spaced, for snippets.
    pub preview: String,
}

fn heading(line: &str) -> Option<&str> {
    let trimmed = line.trim_start();
    let level = trimmed.chars().take_while(|character| *character == '#').count();
    if !(1..=6).contains(&level) {
        return None;
    }
    let rest = &trimmed[level..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    Some(rest.trim().trim_end_matches('#').trim())
}

fn strip_inline(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len());
    let mut index = 0;
    while index < chars.len() {
        let character = chars[index];
        match character {
            '!' if chars.get(index + 1) == Some(&'[') => index += 1,
            ']' if chars.get(index + 1) == Some(&'(') => {
                match chars[index + 2..].iter().position(|item| *item == ')') {
                    Some(end) => index += end + 3,
                    None => index += 1,
                }
                out.push(' ');
            }
            '<' => match chars[index + 1..].iter().position(|item| *item == '>') {
                Some(end) => {
                    let inner: String = chars[index + 1..index + 1 + end].iter().collect();
                    if inner.contains("://") {
                        out.push_str(&inner);
                    }
                    out.push(' ');
                    index += end + 2;
                }
                None => {
                    out.push(character);
                    index += 1;
                }
            },
            '[' | ']' | '*' | '_' | '~' | '`' | '|' | '#' | '>' => {
                out.push(' ');
                index += 1;
            }
            _ => {
                out.push(character);
                index += 1;
            }
        }
    }
    out
}

fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The first `# ` line is the page title and is indexed separately.
pub(crate) fn page_text(markdown: &str) -> PageText {
    let mut headings = Vec::new();
    let mut body = Vec::new();
    let mut preview = Vec::new();
    let mut title_skipped = false;
    let mut in_fence = false;
    for raw in markdown.lines() {
        let line = raw.trim_end_matches('\r');
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            body.push(line.to_owned());
            preview.push(line.to_owned());
            continue;
        }
        if let Some(text) = heading(line) {
            if !title_skipped && trimmed.starts_with("# ") {
                title_skipped = true;
                continue;
            }
            let text = strip_inline(text);
            headings.push(text.clone());
            preview.push(text);
            continue;
        }
        let text = strip_inline(trimmed);
        if !text.trim().is_empty() {
            body.push(text.clone());
            preview.push(text);
        }
    }
    PageText {
        headings: headings.join("\n"),
        body: body.join("\n"),
        preview: collapse(&preview.join(" ")),
    }
}

const BEFORE: usize = 30;
const AFTER: usize = 130;
const PLAIN: usize = 160;

/// Window around the earliest match of any term; the leading text otherwise.
pub(crate) fn snippet(markdown: &str, terms: &[String]) -> String {
    let preview: Vec<char> = page_text(markdown).preview.chars().collect();
    let folded: Vec<char> = preview.iter().map(|character| fold_char(*character)).collect();
    let position = terms
        .iter()
        .filter_map(|term| {
            let needle: Vec<char> = term.chars().map(fold_char).collect();
            if needle.is_empty() || needle.len() > folded.len() {
                return None;
            }
            folded.windows(needle.len()).position(|window| window == needle.as_slice())
        })
        .min();
    let (start, end) = match position {
        Some(position) => (position.saturating_sub(BEFORE), (position + AFTER).min(preview.len())),
        None => (0, PLAIN.min(preview.len())),
    };
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(&preview[start..end]);
    if end < preview.len() {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_headings_body_and_strips_markdown() {
        let text = page_text("# Title\n\nSee [the docs](https://x.y) and ![img](a.png) **bold**\n\n## Setup ##\n- item `code`\n```rust\nlet x_y = 1;\n```\n<b>tag</b> <https://a.b>");
        assert_eq!(text.headings, "Setup");
        assert!(!text.body.contains("Title"));
        assert!(text.body.contains("the docs"));
        assert!(!text.body.contains("https://x.y"));
        assert!(text.body.contains("let x_y = 1;"));
        assert!(text.body.contains("https://a.b"));
        assert!(!text.body.contains("<b>"));
        assert!(text.preview.starts_with("See the docs"));
    }

    #[test]
    fn snippet_centres_on_first_match_case_insensitively() {
        let body = format!("# T\n\n{}NEEDLE here", "x ".repeat(100));
        let window = snippet(&body, &["needle".into()]);
        assert!(window.starts_with('…'));
        assert!(window.contains("NEEDLE here"));
        assert_eq!(snippet("# T\n\nshort body", &["none".into()]), "short body");
    }
}
