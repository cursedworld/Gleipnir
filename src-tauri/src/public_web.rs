use reqwest::{Client, Url, redirect::Policy};
use std::{net::IpAddr, time::Duration};

fn public(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !matches!(
                (a, b, c),
                (0 | 10 | 127 | 224..=255, _, _)
                    | (100, 64..=127, _)
                    | (169, 254, _)
                    | (172, 16..=31, _)
                    | (192, 168, _)
                    | (192, 0, 0 | 2)
                    | (192, 88, 99)
                    | (198, 18 | 19, _)
                    | (198, 51, 100)
                    | (203, 0, 113)
            )
        }
        IpAddr::V6(v) => {
            matches!(v.segments()[0], 0x2000..=0x3fff)
                && !matches!(v.segments()[0], 0x2001 | 0x2002)
        }
    }
}

// Resolve once and pin the validated address. Never follow a redirect implicitly.
#[tauri::command]
pub async fn public_get(url: String, agent: String) -> Result<(u16, String), String> {
    tokio::time::timeout(Duration::from_secs(15), async {
        let url = Url::parse(&url).map_err(|e| e.to_string())?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("Invalid web URL".into());
        }
        let host = url
            .host_str()
            .ok_or("Missing host")?
            .trim_matches(&['[', ']'][..]);
        let addr =
            tokio::net::lookup_host((host, url.port_or_known_default().ok_or("Missing port")?))
                .await
                .map_err(|e| e.to_string())?
                .find(|a| public(a.ip()))
                .ok_or("Public web addresses only")?;
        let client = Client::builder()
            .no_proxy()
            .resolve(host, addr)
            .redirect(Policy::none())
            .user_agent(agent)
            .build()
            .map_err(|e| e.to_string())?;
        let mut res = client.get(url).send().await.map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        while let Some(bytes) = res.chunk().await.map_err(|e| e.to_string())? {
            if buf.len() + bytes.len() > 4 * 1024 * 1024 {
                return Err("Page exceeds 4 MiB".into());
            }
            buf.extend_from_slice(&bytes);
        }
        Ok((
            res.status().as_u16(),
            String::from_utf8_lossy(&buf).into_owned(),
        ))
    })
    .await
    .map_err(|_| "Web timeout")?
}
#[test]
fn rejects_local_addresses() {
    for addr in [
        "127.0.0.1",
        "::1",
        "::ffff:192.168.0.1",
        "169.254.169.254",
        "fd00::1",
        "10.1.2.3",
    ] {
        assert!(!public(addr.parse().unwrap()));
    }
    assert!(public("1.1.1.1".parse().unwrap()));
}
