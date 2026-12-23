//! Bounded GGUF v2/v3 metadata probe. Never parse tensors or allocate token tables.
use std::collections::HashMap;
use std::io::{BufReader, Read, Seek};

fn number<const N: usize>(r: &mut impl Read) -> Option<u64> {
    let mut bytes = [0; 8];
    r.read_exact(&mut bytes[..N]).ok()?;
    Some(u64::from_le_bytes(bytes))
}
fn text(r: &mut impl Read, max: u64) -> Option<String> {
    let n = number::<8>(r)?;
    if n > max {
        return None;
    }
    let mut bytes = vec![0; n as usize];
    r.read_exact(&mut bytes).ok()?;
    String::from_utf8(bytes).ok()
}
fn skip(r: &mut (impl Read + Seek), kind: u64, n: u64) -> Option<()> {
    let width = match kind {
        0 | 1 | 7 => 1,
        2 | 3 => 2,
        4..=6 => 4,
        10..=12 => 8,
        8 => {
            if n > 1_000_000 {
                return None;
            }
            for _ in 0..n {
                let len = number::<8>(r)?;
                skip(r, 0, len)?;
            }
            return Some(());
        }
        _ => return None,
    };
    let len = n.checked_mul(width)?;
    if len > 64 * 1024 * 1024 {
        return None;
    }
    r.seek_relative(len as i64).ok()?;
    Some(())
}

fn metadata(mut r: impl Read + Seek) -> Option<(u64, u64)> {
    if number::<4>(&mut r)? != u32::from_le_bytes(*b"GGUF") as u64
        || !matches!(number::<4>(&mut r)?, 2 | 3)
    {
        return None;
    }
    number::<8>(&mut r)?;
    let count = number::<8>(&mut r)?;
    let mut arch = None;
    let mut fields = HashMap::new();
    if count > 8192 {
        return None;
    }
    for _ in 0..count {
        if r.stream_position().ok()? > 64 * 1024 * 1024 {
            return None;
        }
        let key = text(&mut r, 512)?;
        let kind = number::<4>(&mut r)?;
        match kind {
            8 if key == "general.architecture" => arch = Some(text(&mut r, 128)?),
            4 => {
                fields.insert(key, number::<4>(&mut r)?);
            }
            9 => {
                let ty = number::<4>(&mut r)?;
                let n = number::<8>(&mut r)?;
                skip(&mut r, ty, n)?;
            }
            _ => skip(&mut r, kind, 1)?,
        }
    }
    let arch = arch?;
    let get = |name: &str| fields.get(&format!("{arch}.{name}")).copied();
    let layers = get("block_count")?;
    let heads = get("attention.head_count")?;
    let kv = get("attention.head_count_kv").unwrap_or(heads);
    let dim = get("embedding_length")?.checked_div(heads)?;
    let k = get("attention.key_length").unwrap_or(dim);
    let v = get("attention.value_length").unwrap_or(dim);
    let bytes = layers
        .checked_mul(kv)?
        .checked_mul(k.checked_add(v)?)?
        .checked_mul(2)?;
    (bytes > 0 && bytes <= u32::MAX as u64).then_some((layers, bytes))
}

fn estimate(r: impl Read + Seek) -> Option<u64> {
    metadata(r).map(|(_, bytes)| bytes)
}

pub(crate) fn layout(path: &std::path::Path) -> Option<(u64, u64)> {
    metadata(BufReader::new(std::fs::File::open(path).ok()?))
}

#[tauri::command]
pub async fn gguf_kv_bytes(path: String) -> Option<u64> {
    let path = std::path::PathBuf::from(path);
    if !path.is_absolute()
        || !path.extension()?.to_str()?.eq_ignore_ascii_case("gguf")
        || !path.is_file()
    {
        return None;
    }
    tokio::task::spawn_blocking(move || estimate(BufReader::new(std::fs::File::open(path).ok()?)))
        .await
        .ok()?
}

#[test]
fn kv_from_synthetic_header() {
    let mut data = b"GGUF".to_vec();
    data.extend(3u32.to_le_bytes());
    data.extend(0u64.to_le_bytes());
    data.extend(5u64.to_le_bytes());
    let string = |b: &mut Vec<u8>, s: &str| {
        b.extend((s.len() as u64).to_le_bytes());
        b.extend(s.as_bytes())
    };
    string(&mut data, "general.architecture");
    data.extend(8u32.to_le_bytes());
    string(&mut data, "demo");
    for (key, n) in [
        ("block_count", 32u32),
        ("attention.head_count", 32),
        ("attention.head_count_kv", 32),
        ("embedding_length", 4096),
    ] {
        string(&mut data, &format!("demo.{key}"));
        data.extend(4u32.to_le_bytes());
        data.extend(n.to_le_bytes());
    }
    assert_eq!(estimate(std::io::Cursor::new(&data)), Some(524288));
    data.pop();
    assert_eq!(estimate(std::io::Cursor::new(&data)), None);
}
