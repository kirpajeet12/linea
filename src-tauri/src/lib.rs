// Linea desktop shell. The whole CAD app is the web build in ../dist; this wraps it
// in a native window on macOS and Windows and opens drawings handed to it by the OS:
// double-click / "Open with" (macOS sends an Opened event, Windows passes the path
// as an argument) and `open -a Linea file.dxf`, which is what DXF Drafter's
// open_in_linea tool uses when the Linea bridge isn't running.
mod license;

use std::path::PathBuf;
use std::sync::Mutex;
#[allow(unused_imports)]
use tauri::{Manager, RunEvent};
use tauri::webview::PageLoadEvent;

#[derive(Default)]
struct Pending {
    loaded: bool,
    files: Vec<PathBuf>,
}

fn is_drawing(p: &PathBuf) -> bool {
    matches!(p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(), Some("dxf" | "dwg"))
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
fn base64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { B64[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

// Hand a file to the web app; it opens DXF directly and converts DWG with LibreDWG.
fn open_js(path: &PathBuf) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "drawing.dxf".into());
    Some(format!(
        "(window.__lineaOpen = window.__lineaOpen || []).push([{}, \"{}\"])",
        serde_json::to_string(&name).unwrap_or_else(|_| "\"drawing.dxf\"".into()),
        base64(&bytes)
    ))
}

#[cfg_attr(not(any(target_os = "macos", target_os = "ios")), allow(dead_code))]
fn open_files<R: tauri::Runtime>(app: &tauri::AppHandle<R>, files: Vec<PathBuf>) {
    let files: Vec<PathBuf> = files.into_iter().filter(is_drawing).collect();
    if files.is_empty() { return; }
    let state = app.state::<Mutex<Pending>>();
    let mut st = state.lock().unwrap();
    match app.get_webview_window("main") {
        Some(w) if st.loaded => {
            files.iter().filter_map(open_js).for_each(|js| { let _ = w.eval(&js); });
            let _ = w.set_focus();
        }
        _ => st.files.extend(files),
    }
}

fn lic<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<license::License, String> {
    Ok(license::License::new(app.path().app_data_dir().map_err(|e| e.to_string())?))
}

/// Only official installers (built by .github/workflows/desktop.yml with
/// LINEA_OFFICIAL_BUILD=1) ask for the free registration key. A build from source,
/// a fork or `npm run tauri dev` never shows the licence card. Linea is GPL: the key
/// counts users of the official downloads, it is not copy protection.
const OFFICIAL_BUILD: bool = option_env!("LINEA_OFFICIAL_BUILD").is_some();

#[tauri::command]
fn license_status(app: tauri::AppHandle) -> Result<license::Status, String> {
    if !OFFICIAL_BUILD {
        return Ok(license::Status { licensed: true, plan: Some("source build".into()), site: license::SITE.into(), message: None });
    }
    let l = lic(&app)?;
    let st = l.status();
    if st.licensed { std::thread::spawn(move || l.ping_if_due()); }
    Ok(st)
}

#[tauri::command]
async fn license_activate(app: tauri::AppHandle, key: String) -> Result<license::Status, String> {
    let l = lic(&app)?;
    tauri::async_runtime::spawn_blocking(move || l.activate(&key)).await.map_err(|e| e.to_string())?
}

/// Open the Linea website (to get a free key) in the default browser.
#[tauri::command]
fn open_signup() {
    let url = &format!("{}/#download", license::SITE);
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    let _ = r;
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let args: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).filter(is_drawing).collect();
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![license_status, license_activate, open_signup])
        .manage(Mutex::new(Pending { loaded: false, files: args }))
        .on_page_load(|view, payload| {
            if payload.event() != PageLoadEvent::Finished { return; }
            let state = view.state::<Mutex<Pending>>();
            let mut st = state.lock().unwrap();
            st.loaded = true;
            for js in std::mem::take(&mut st.files).iter().filter_map(open_js) { let _ = view.eval(&js); }
        })
        .build(tauri::generate_context!())
        .expect("error while building Linea")
        .run(|app, event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let RunEvent::Opened { urls } = &event {
                open_files(app, urls.iter().filter_map(|u| u.to_file_path().ok()).collect());
            }
            let _ = (app, &event);
        });
}
