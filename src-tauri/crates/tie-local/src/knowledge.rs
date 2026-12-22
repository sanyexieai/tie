//! Conservative hints for knowledge routing. This is not a credential vault.
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, PartialEq, Eq, Copy, Clone, PartialOrd, Ord)]
pub enum Risk {
    General,
    Device,
    Credential,
}

pub fn classify(text: &str) -> Risk {
    static SECRET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?i)-----BEGIN[ ](?:[A-Z0-9]+[ ])*PRIVATE[ ]KEY-----|(?:bearer\s+|gh[pousr]_|github_pat_|sk-)[a-z0-9_.\-]{8,}|(?:password|passwd|access[_-]?token|refresh[_-]?token|api[_-]?key|secret|token|密码|密钥|令牌)["']?\s*[:=：]\s*["']?[^\s"'<>]{3,}|://[^\s/:]+:[^\s/@]+@"#
    ).unwrap()
    });
    static DEVICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)(?:^|[^a-z0-9])(?:[a-z]:[\\/]|\\\\[^\s\\]+\\|~[/\\]|/(?:home|users|root|mnt|media|vol\d+|var|private|opt|etc|tmp|usr|srv|data|storage|volumes|applications|library|system|windows)/)|file:/|content://|tie://file/|%[a-z0-9_]+%[\\/]|(?:localhost|127\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|\[::1\])(?:\b|:)|本机(?:路径|目录|配置|代理|端口|用户名|环境)|这台电脑"
    ).unwrap()
    });
    if SECRET.is_match(text) {
        Risk::Credential
    } else if DEVICE.is_match(text) {
        Risk::Device
    } else {
        Risk::General
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn known_local_and_secret_examples() {
        for raw in [
            r"仓库 C:\code\tie",
            "/home/me/tie",
            "~/src",
            r"\\nas\share",
            "http://192.168.0.1",
            "file:///docs",
            "tie://file/src_x/y",
        ] {
            assert_eq!(classify(raw), Risk::Device, "{raw}");
        }
        for raw in [
            "token=fixture-value",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            r#"{"password":"fixture"}"#,
            "https://foo:bar@example.org/",
        ] {
            assert_eq!(classify(raw), Risk::Credential, "{raw}");
        }
        assert_eq!(
            classify("Windows 构建前核对版本，发布后验证哈希。https://example.org/releases"),
            Risk::General
        );
    }
}
