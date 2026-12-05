/**
 * What a scanned QR holds when it is not one of the wallet's own requests.
 * Nothing here is acted on at scan time: the sheet shows it and the user taps.
 */
export type ScannedKind =
    | "link"
    | "phone"
    | "sms"
    | "email"
    | "location"
    | "wifi"
    | "contact"
    | "text";

export type ScannedFieldLabel =
    | "network"
    | "password"
    | "security"
    | "name"
    | "phone"
    | "email"
    | "organization";

export interface ScannedField {
    label: ScannedFieldLabel | null;
    value: string;
    /** Set when tapping the row should hand it to the OS (call, email). */
    href?: string;
}

export interface ScannedItem {
    kind: ScannedKind;
    fields: ScannedField[];
    /** The primary action, opened only when the user taps it. */
    openUrl: string | null;
}

export const textItem = (text: string): ScannedItem => ({
    kind: "text",
    fields: [{ label: null, value: text }],
    openUrl: null,
});

/**
 * Returns what to show for a scanned QR, or null when the wallet handles it
 * itself: any w3ds:// URI, blind-vote links, and auth links (they carry both
 * `session` and `redirect` params, whatever their scheme or host).
 */
export function scannedItemFor(
    content: string,
    android = /android/i.test(globalThis.navigator?.userAgent ?? ""),
): ScannedItem | null {
    const text = content.trim();
    const head = text.slice(0, 11).toUpperCase();
    // These parse as URLs ("wifi:" scheme), so they are matched first.
    if (head.startsWith("WIFI:")) return wifiItem(text);
    if (head.startsWith("MECARD:")) {
        return contactItem(semicolonFields(text.slice(7)), text);
    }
    if (head === "BEGIN:VCARD") return contactItem(vcardFields(text), text);

    let url: URL;
    try {
        url = new URL(text);
    } catch {
        return textItem(text);
    }
    if (url.protocol === "w3ds:") return null;
    if (url.pathname.includes("/blind-vote")) return null;
    if (url.searchParams.has("session") && url.searchParams.has("redirect")) {
        return null;
    }

    const target = decode(url.pathname);
    switch (url.protocol) {
        case "http:":
        case "https:":
            return single("link", url.toString(), url.toString());
        case "tel:":
            return single("phone", target, url.toString());
        case "mailto:":
            return single("email", target, url.toString());
        case "sms:":
        case "smsto:": {
            // SMSTO:<number>:<body> — the body is dropped, only the number is used.
            const number = target.split(":")[0];
            return single("sms", number, `sms:${number}`);
        }
        case "geo:": {
            const match = target.match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
            if (!match) return textItem(text);
            const coords = `${match[1]},${match[2]}`;
            // iOS has no geo: handler, so it gets an Apple Maps link instead.
            const mapUrl = android
                ? `geo:${coords}?q=${coords}`
                : `https://maps.apple.com/?ll=${coords}&q=${coords}`;
            return single("location", `${match[1]}, ${match[2]}`, mapUrl);
        }
        default:
            // javascript:, data:, file: and unknown schemes are only ever shown.
            return textItem(text);
    }
}

const single = (
    kind: ScannedKind,
    value: string,
    openUrl: string,
): ScannedItem => ({ kind, fields: [{ label: null, value }], openUrl });

function decode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/** Parses `K:value;K:value;;` (WIFI and MECARD), honouring backslash escapes. */
function semicolonFields(body: string): [string, string][] {
    const fields: [string, string][] = [];
    for (const part of body.match(/(?:\\.|[^;\\])+/g) ?? []) {
        const colon = part.indexOf(":");
        if (colon < 1) continue;
        fields.push([
            part.slice(0, colon).toUpperCase(),
            part.slice(colon + 1).replace(/\\(.)/g, "$1"),
        ]);
    }
    return fields;
}

/** Parses vCard lines into `[property, value]`, dropping groups and params. */
function vcardFields(text: string): [string, string][] {
    const fields: [string, string][] = [];
    // A line starting with whitespace continues the previous one.
    for (const line of text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon < 1) continue;
        // "item1.TEL;TYPE=CELL" -> "TEL"
        const name = line.slice(0, colon).split(";")[0].split(".").pop() ?? "";
        fields.push([
            name.toUpperCase(),
            line
                .slice(colon + 1)
                .replace(/\\n/gi, " ")
                .replace(/\\(.)/g, "$1"),
        ]);
    }
    return fields;
}

function wifiItem(text: string): ScannedItem {
    const wifi = new Map(semicolonFields(text.slice(5)));
    const ssid = wifi.get("S");
    if (!ssid) return textItem(text);
    const security = wifi.get("T");
    const open = !security || security.toLowerCase() === "nopass";
    const fields: ScannedField[] = [{ label: "network", value: ssid }];
    const password = wifi.get("P");
    if (password && !open) fields.push({ label: "password", value: password });
    if (security && !open) fields.push({ label: "security", value: security });
    return { kind: "wifi", fields, openUrl: null };
}

function contactItem(pairs: [string, string][], text: string): ScannedItem {
    const fields: ScannedField[] = [];
    const first = (key: string) => pairs.find(([k]) => k === key)?.[1];
    // N is "Family;Given" (vCard) or "Family,Given" (MECARD).
    const name =
        first("FN") ??
        first("N")
            ?.split(/[;,]/)
            .filter(Boolean)
            .slice(0, 2)
            .reverse()
            .join(" ");
    if (name) fields.push({ label: "name", value: name });
    for (const [key, raw] of pairs) {
        const value = raw.trim();
        if (!value) continue;
        if (key === "TEL") {
            const number = value.replace(/^tel:/i, "");
            fields.push({
                label: "phone",
                value: number,
                href: `tel:${number}`,
            });
        } else if (key === "EMAIL") {
            fields.push({ label: "email", value, href: `mailto:${value}` });
        } else if (key === "ORG") {
            fields.push({
                label: "organization",
                value: value.split(";").filter(Boolean).join(", "),
            });
        }
    }
    if (fields.length === 0) return textItem(text);
    return { kind: "contact", fields, openUrl: null };
}
