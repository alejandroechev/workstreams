//! Azure DevOps URL helpers shared by the PR inbox, pipeline watches and
//! planning. Nothing in this module talks to Azure DevOps.

/// Decodes `%XX` escapes. Hand-rolled to avoid a dependency for one function.
pub(crate) fn percent_decode(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Project names with spaces are ordinary and arrive percent-encoded.
    #[test]
    fn decodes_percent_encoded_segments() {
        assert_eq!(percent_decode("My%20Project"), "My Project");
        assert_eq!(percent_decode("caf%C3%A9"), "café");
    }

    #[test]
    fn leaves_a_malformed_escape_as_it_is() {
        assert_eq!(percent_decode("100%zz"), "100%zz");
        assert_eq!(percent_decode("plain"), "plain");
    }
}
