//! Static UI hosting: `GET /apps/{app}/ui/*` serves files from the app's built UI directory with the right content
//! type; any path without a file extension that is not found falls back to index.html (single-page-app routing).

use crate::Shared;
use axum::extract::{Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};

pub fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "mp3" => "audio/mpeg",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

/// Only plain relative paths: no "..", no absolute paths, no backslashes, no hidden files.
fn clean(path: &str) -> Option<String> {
    let mut parts = Vec::new();
    for p in path.split('/') {
        if p.is_empty() {
            continue;
        }
        if p.starts_with('.') || p.contains('\\') || p.contains('\0') {
            return None;
        }
        parts.push(p);
    }
    Some(parts.join("/"))
}

async fn file(dir: &str, rel: &str) -> Option<(Vec<u8>, String)> {
    let full = format!("{}/{}", dir.trim_end_matches('/'), rel);
    let meta = tokio::fs::metadata(&full).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((tokio::fs::read(&full).await.ok()?, rel.to_string()))
}

async fn respond(gw: &Shared, app: &str, path: &str) -> Response {
    let Some(dir) = gw.config.ui.get(app) else { return (StatusCode::NOT_FOUND, "no UI").into_response() };
    let Some(rel) = clean(path) else { return (StatusCode::NOT_FOUND, "not found").into_response() };
    let rel = if rel.is_empty() { "index.html".to_string() } else { rel };
    let found = match file(dir, &rel).await {
        Some(f) => Some(f),
        None if !rel.rsplit('/').next().unwrap_or("").contains('.') => file(dir, "index.html").await,
        None => None,
    };
    let Some((bytes, served)) = found else { return (StatusCode::NOT_FOUND, "not found").into_response() };
    // Hashed build assets never change; the HTML shell is always revalidated.
    let cache = if served.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    ([(header::CONTENT_TYPE, content_type(&served)), (header::CACHE_CONTROL, cache)], bytes).into_response()
}

pub async fn index_redirect(Path(app): Path<String>) -> Redirect {
    Redirect::permanent(&format!("/apps/{app}/ui/"))
}

pub async fn serve_root(State(gw): State<Shared>, Path(app): Path<String>) -> Response {
    respond(&gw, &app, "").await
}

pub async fn serve(State(gw): State<Shared>, Path((app, path)): Path<(String, String)>) -> Response {
    respond(&gw, &app, &path).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths_and_types() {
        assert_eq!(clean("a/../b"), None);
        assert_eq!(clean("/assets//x.js").as_deref(), Some("assets/x.js"));
        assert_eq!(clean(".env"), None);
        assert_eq!(content_type("assets/x.js"), "text/javascript; charset=utf-8");
        assert_eq!(content_type("a/b.MP3"), "audio/mpeg");
    }
}
