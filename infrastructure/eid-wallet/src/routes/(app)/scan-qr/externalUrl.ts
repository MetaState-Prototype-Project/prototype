/**
 * Returns the URL to hand to the OS when a scanned QR is not one of ours,
 * or null when the wallet should handle it itself.
 *
 * Ours: any w3ds:// URI, blind-vote links, and auth links (they carry both
 * `session` and `redirect` params, whatever their scheme or host).
 */
export function externalUrlFor(content: string): string | null {
    let url: URL;
    try {
        url = new URL(content.trim());
    } catch {
        return null;
    }
    if (url.protocol === "w3ds:") return null;
    if (url.pathname.includes("/blind-vote")) return null;
    if (url.searchParams.has("session") && url.searchParams.has("redirect")) {
        return null;
    }
    // Only schemes the OS can sensibly open; skip javascript:, data:, file: etc.
    if (!OPENABLE_SCHEMES.includes(url.protocol)) return null;
    return url.toString();
}

const OPENABLE_SCHEMES = ["http:", "https:", "mailto:", "tel:", "sms:"];
