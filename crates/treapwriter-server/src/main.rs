use std::net::SocketAddr;
use std::path::PathBuf;
use treapwriter_server::{serve, Config};

const USAGE: &str =
    "usage: treapwriter-server [--port N] [--host ADDR] [--web DIR | --no-web] [--data DIR] [--fsync]
                       [--allow-origin ORIGIN]...

  --port N     listen port (default 8738; 0 picks a free one)
  --host ADDR  listen address (default 127.0.0.1)
  --web DIR    static directory to serve (default: ./web, else the repo's web/)
  --no-web     serve only the WebSocket and API endpoints
  --data DIR   keep each document in DIR; without it a restart loses them all
  --fsync      fsync the log after every accepted batch
  --allow-origin ORIGIN
               let pages of ORIGIN (https://docs.example) open the socket too,
               or of any site with '*'. Pages this server serves always may.
               Needed when the pages come from another host, or a proxy in
               front changes the Host header";

fn main() {
    if let Err(e) = run() {
        eprintln!("treapwriter-server: {e}\n\n{USAGE}");
        std::process::exit(2);
    }
}

fn run() -> Result<(), String> {
    let mut port: u16 = 8738;
    let mut host = "127.0.0.1".to_string();
    let mut web: Option<PathBuf> = None;
    let mut no_web = false;
    let mut cfg = Config::default();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or_else(|| format!("{name} needs a value"));
        match arg.as_str() {
            "--port" => {
                port = value("--port")?
                    .parse()
                    .map_err(|e| format!("--port: {e}"))?
            }
            "--host" => host = value("--host")?,
            "--web" => web = Some(PathBuf::from(value("--web")?)),
            "--no-web" => no_web = true,
            "--data" => cfg.data_dir = Some(PathBuf::from(value("--data")?)),
            "--fsync" => cfg.sync = true,
            "--allow-origin" => cfg.allow_origins.push(value("--allow-origin")?),
            "-h" | "--help" => {
                println!("{USAGE}");
                return Ok(());
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if !no_web {
        let dir = web.unwrap_or_else(|| {
            let local = PathBuf::from("web");
            if local.join("index.html").exists() {
                local
            } else {
                PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../web"))
            }
        });
        if !dir.is_dir() {
            return Err(format!("web directory {} not found", dir.display()));
        }
        cfg.web_dir = Some(dir);
    }
    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("bad address: {e}"))?;
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(async move {
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .map_err(|e| format!("bind {addr}: {e}"))?;
        let local = listener.local_addr().map_err(|e| e.to_string())?;
        // Tests and scripts read this line to learn the port when started with --port 0.
        println!("treapwriter-server listening on http://{local}");
        if let Some(dir) = &cfg.web_dir {
            println!("  serving {}", dir.display());
        }
        if let Some(dir) = &cfg.data_dir {
            println!("  logging documents to {}", dir.display());
        } else {
            eprintln!(
                "treapwriter-server: warning: no --data directory, so documents live in memory only \
                 and are gone when the server stops"
            );
        }
        tokio::select! {
            r = serve(listener, cfg) => r.map_err(|e| e.to_string()),
            _ = tokio::signal::ctrl_c() => Ok(()),
        }
    })
}
