import { m } from "$lib/i18n";
import { clearDeepLink, peekDeepLink } from "$lib/stores/deepLink";
import {
    authCallbackBody,
    deeplinkLoginUrl,
    isMandateRequested,
    planAuthSigning,
} from "$lib/utils/authMandate";
import {
    cleanPlatformLogo,
    cleanPlatformName,
    readPlatformBranding,
} from "$lib/utils/platformBranding";
import { getVersion } from "@tauri-apps/api/app";
import {
    Format,
    type PermissionState,
    type Scanned,
    cancel,
    checkPermissions,
    openAppSettings,
    requestPermissions,
    scan,
} from "@tauri-apps/plugin-barcode-scanner";
import { openUrl } from "@tauri-apps/plugin-opener";
import axios from "axios";
import { type Writable, get, writable } from "svelte/store";
import { authenticate } from "wallet-sdk";
import { type ScannedItem, scannedItemFor, textItem } from "./scannedItem";

import type { GlobalState } from "$lib/global";
import {
    ENAME_NOT_FOUND,
    REGISTRY_UNAVAILABLE,
    createOwnSocialBindingMirror,
    createSocialConnectionDoc,
    fetchNameFromVault,
    getCanonicalBindingDocString,
    resolveVaultUri,
} from "$lib/utils";

export interface SigningData {
    type?: string;
    pollId?: string;
    voteData?: Record<string, unknown>;
    userId?: string;
    sessionId?: string;
    message?: string;
    redirect?: string;
    platform_url?: string;
    pollDetails?: {
        title: string;
        creatorName: string;
        options: string[];
    };
    platformUrl?: string;
}

export interface DeepLinkData {
    type: string;
    platform?: string;
    /** Display name for the approval card (w3ds://auth `name`). */
    name?: string;
    /** https logo URL for the approval card (w3ds://auth `logo`). */
    logo?: string;
    session?: string;
    /** `v1` when the platform asked for an auth mandate (w3ds://auth `mandate`). */
    mandate?: string;
    redirect?: string;
    redirect_uri?: string;
    data?: string;
    pollId?: string;
}

export interface RevealedVoteData {
    chosenOption: string;
    pollId: string;
    voterId?: string;
}

interface CreateScanLogicParams {
    globalState: GlobalState;
    goto: (path: string) => Promise<void>;
}

interface ScanStores {
    platform: Writable<string | null>;
    /** The `name` a platform passed in its auth link, cleaned. */
    platformDisplayName: Writable<string | null>;
    /** The https `logo` a platform passed in its auth link. */
    platformLogo: Writable<string | null>;
    hostname: Writable<string | null>;
    session: Writable<string | null>;
    codeScannedDrawerOpen: Writable<boolean>;
    loggedInDrawerOpen: Writable<boolean>;
    /** A scanned QR that is not a wallet request, shown until dismissed. */
    scannedItem: Writable<ScannedItem | null>;
    signingDrawerOpen: Writable<boolean>;
    scannedData: Writable<Scanned | undefined>;
    scanning: Writable<boolean>;
    loading: Writable<boolean>;
    redirect: Writable<string | null>;
    signingSessionId: Writable<string | null>;
    signingData: Writable<SigningData | null>;
    isSigningRequest: Writable<boolean>;
    showSigningSuccess: Writable<boolean>;
    isBlindVotingRequest: Writable<boolean>;
    selectedBlindVoteOption: Writable<number | null>;
    blindVoteError: Writable<string | null>;
    isSubmittingBlindVote: Writable<boolean>;
    isRevealRequest: Writable<boolean>;
    revealPollId: Writable<string | null>;
    revealError: Writable<string | null>;
    isRevealingVote: Writable<boolean>;
    revealSuccess: Writable<boolean>;
    revealedVoteData: Writable<RevealedVoteData | null>;
    authError: Writable<string | null>;
    signingError: Writable<string | null>;
    authLoading: Writable<boolean>;
    isFromScan: Writable<boolean>;
    cameraPermissionDenied: Writable<boolean>;
    socialBindingDrawerOpen: Writable<boolean>;
    socialBindingRequesterEname: Writable<string | null>;
    socialBindingRequesterName: Writable<string | null>;
    socialBindingLoading: Writable<boolean>;
    socialBindingError: Writable<string | null>;
    socialBindingSuccess: Writable<boolean>;
    socialBindingRelationDescription: Writable<string>;
}

interface ScanActions {
    startScan: () => Promise<void>;
    cancelScan: () => Promise<void>;
    handleAuth: () => Promise<void>;
    handleSignVote: () => Promise<void>;
    handleBlindVote: () => Promise<void>;
    handleRevealVote: () => Promise<void>;
    handleSuccessOkay: () => Promise<void>;
    closeDrawer: () => Promise<void>;
    setCodeScannedDrawerOpen: (value: boolean) => void;
    setLoggedInDrawerOpen: (value: boolean) => void;
    setSigningDrawerOpen: (value: boolean) => void;
    setRevealRequestOpen: (value: boolean) => void;
    handleBlindVoteSelection: (value: number | null) => void;
    handleAuthRequest: (content: string) => void;
    handleSigningRequest: (content: string) => void;
    handleRevealRequest: (content: string) => void;
    handleDeepLinkData: (data: DeepLinkData) => Promise<void>;
    handleBlindVotingRequest: (
        blindVoteData: SigningData,
        platformUrl: string | null,
        redirectUri: string | null,
    ) => Promise<void>;
    initialize: () => Promise<() => void>;
    retryPermission: () => Promise<void>;
    handleOpenSettings: () => Promise<void>;
    handleSocialBindingRequest: (content: string) => Promise<void>;
    handleSocialBinding: () => Promise<void>;
    closeSocialBindingDrawer: () => void;
}

interface ScanLogic {
    stores: ScanStores;
    actions: ScanActions;
}

// Module-scoped guard — survives Scan QR page re-mounts. The per-instance
// `scanning` store is recreated on every mount, so it can't stop a remount
// from firing scan() while a previous native scan is still alive. Two
// overlapping scan() calls deadlock the barcode-scanner plugin's command
// mutex on the main thread, which iOS then kills via the 0x8BADF00D watchdog.
let scanInFlight = false;

export function createScanLogic({
    globalState,
    goto,
}: CreateScanLogicParams): ScanLogic {
    const platform = writable<string | null>(null);
    const platformDisplayName = writable<string | null>(null);
    const platformLogo = writable<string | null>(null);
    const hostname = writable<string | null>(null);
    const session = writable<string | null>(null);
    /** The current auth offer asked for a signed mandate instead of the bare session. */
    const mandateRequested = writable(false);
    const codeScannedDrawerOpen = writable(false);
    const loggedInDrawerOpen = writable(false);
    const scannedItem = writable<ScannedItem | null>(null);
    const signingDrawerOpen = writable(false);
    const scannedData = writable<Scanned | undefined>(undefined);
    const scanning = writable(false);
    const loading = writable(false);
    const redirect = writable<string | null>(null);
    const signingSessionId = writable<string | null>(null);
    const signingData = writable<SigningData | null>(null);
    const isSigningRequest = writable(false);
    const showSigningSuccess = writable(false);
    const isBlindVotingRequest = writable(false);
    const selectedBlindVoteOption = writable<number | null>(null);
    const blindVoteError = writable<string | null>(null);
    const isSubmittingBlindVote = writable(false);
    const isRevealRequest = writable(false);
    const revealPollId = writable<string | null>(null);
    const revealError = writable<string | null>(null);
    const isRevealingVote = writable(false);
    const revealSuccess = writable(false);
    const revealedVoteData = writable<RevealedVoteData | null>(null);
    const authError = writable<string | null>(null);
    const signingError = writable<string | null>(null);
    const authLoading = writable(false);
    const isFromScan = writable(false);
    const cameraPermissionDenied = writable(false);
    const socialBindingDrawerOpen = writable(false);
    const socialBindingRequesterEname = writable<string | null>(null);
    const socialBindingRequesterName = writable<string | null>(null);
    const socialBindingLoading = writable(false);
    const socialBindingError = writable<string | null>(null);
    const socialBindingSuccess = writable(false);
    const socialBindingRelationDescription = writable("");

    let permissionsNullable: PermissionState | null = null;

    async function startScan() {
        // Reset permission denied state when attempting to scan
        cameraPermissionDenied.set(false);

        let permissions: PermissionState | null = null;
        try {
            permissions = await checkPermissions();
        } catch {
            permissions = null;
        }

        if (permissions === "prompt" || permissions === "denied") {
            permissions = await requestPermissions();
        }

        permissionsNullable = permissions;

        // If permission is still denied after requesting, inform the user
        if (permissions !== "granted") {
            console.warn("Camera permission denied or unavailable");
            cameraPermissionDenied.set(true);
            return;
        }

        if (permissions === "granted") {
            const formats = [Format.QRCode];
            const windowed = true;
            // Module-scoped guard blocks overlapping scans across re-mounts,
            // not just within this instance's lifetime.
            if (scanInFlight || get(scanning)) return;
            // Don't start scanning if any drawer is already open
            if (
                get(codeScannedDrawerOpen) ||
                get(loggedInDrawerOpen) ||
                get(scannedItem) !== null ||
                get(signingDrawerOpen) ||
                get(isRevealRequest) ||
                get(socialBindingDrawerOpen)
            )
                return;
            // Tear down any stale native scan session left behind by a
            // previous mount before starting a new one. Without this, the
            // second scan() re-enters the plugin's command mutex and hangs
            // the main thread (0x8BADF00D watchdog kill).
            try {
                await cancel();
            } catch {
                // No active session to cancel — fine.
            }
            scanInFlight = true;
            scanning.set(true);

            scan({ formats, windowed })
                .then((res) => {
                    scannedData.set(res);
                    const content = res.content;
                    const item = scannedItemFor(content);
                    if (item) {
                        scannedItem.set(item);
                    } else if (content.startsWith("w3ds://social_binding")) {
                        handleSocialBindingRequest(content).catch((err) => {
                            console.error(
                                "[SocialBinding] unhandled error:",
                                err,
                            );
                            socialBindingError.set(m.scan_error_social_parse());
                        });
                    } else if (content.startsWith("w3ds://sign")) {
                        handleSigningRequest(content);
                    } else if (content.startsWith("w3ds://reveal")) {
                        handleRevealRequest(content);
                    } else if (content.includes("/blind-vote")) {
                        try {
                            const url = new URL(content);
                            const sessionId = url.searchParams.get("session");
                            const base64Data = url.searchParams.get("data");
                            const redirectUri =
                                url.searchParams.get("redirect_uri");
                            const platformUrl =
                                url.searchParams.get("platform_url");

                            if (
                                sessionId &&
                                base64Data &&
                                redirectUri &&
                                platformUrl
                            ) {
                                const decodedString = atob(
                                    decodeURIComponent(base64Data),
                                );
                                const decodedData: SigningData =
                                    JSON.parse(decodedString);

                                if (decodedData.type === "blind-vote") {
                                    handleBlindVotingRequest(
                                        decodedData,
                                        platformUrl,
                                        redirectUri,
                                    );
                                    return;
                                }
                            }
                        } catch (error) {
                            console.error(
                                "Error parsing blind voting HTTP URL:",
                                error,
                            );
                        }
                        handleScannedAuthRequest(content);
                    } else {
                        handleScannedAuthRequest(content);
                    }
                })
                .catch((error) => {
                    console.error("Scan error:", error);
                })
                .finally(() => {
                    scanInFlight = false;
                    scanning.set(false);
                });
        }
    }

    async function cancelScan() {
        await cancel();
        scanInFlight = false;
        scanning.set(false);
    }

    async function retryPermission() {
        // Check current permission state
        let permissions: PermissionState | null = null;
        try {
            permissions = await checkPermissions();
        } catch {
            permissions = null;
        }

        // If permission is denied (not just prompt), open app settings
        // because the OS won't show the permission dialog again
        if (permissions === "denied") {
            await openAppSettings();
            return;
        }

        // Otherwise, attempt to request permissions again
        cameraPermissionDenied.set(false);
        await startScan();
    }

    async function handleOpenSettings() {
        await openAppSettings();
    }

    async function handleAuth() {
        const vault = await globalState.vaultController.vault;
        if (!vault || !get(redirect)) return;

        // Clear previous errors and set loading state
        authError.set(null);
        authLoading.set(true);

        try {
            const sessionPayload = get(session) as string;

            // A legacy offer signs the session itself, exactly as before; a
            // mandate offer signs the mandate for this user and platform.
            const plan = planAuthSigning({
                session: sessionPayload,
                redirect: get(redirect) as string,
                mandateRequested: get(mandateRequested),
                ename: vault.ename,
            });

            const { signature } = await authenticate(
                globalState.walletSdkAdapter,
                {
                    sessionId: plan.bytes,
                    keyId: "default",
                    context: "signing",
                },
            );

            if (!vault.ename) {
                throw new Error("Failed to get W3ID");
            }

            if (plan.mandate) {
                // Recorded before the platform hears of it, so the login is
                // already the latest one when the platform first acts on it.
                // A failed write never blocks the login: the platform just
                // cannot act as the user until a later login is recorded.
                try {
                    await globalState.vaultController.appendAuthMandate({
                        payload: plan.mandate,
                        signature,
                    });
                } catch (ledgerError) {
                    console.warn(
                        "Could not record the login in the eVault ledger:",
                        ledgerError,
                    );
                }
            }

            const redirectUrl = get(redirect);
            if (!redirectUrl) {
                throw new Error(
                    "No redirect URL configured for authentication",
                );
            }

            const appVersion = await getVersion();
            const fromScan = get(isFromScan);

            if (fromScan) {
                // For scan: Make POST request with JSON payload
                const payload = authCallbackBody({
                    ename: vault.ename,
                    session: get(session) as string,
                    signature: signature,
                    appVersion,
                    mandate: plan.mandate,
                });

                console.log(`📤 Making POST request to: ${redirectUrl}`);
                console.log("📦 Payload:", payload);

                const response = await fetch(redirectUrl, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(payload),
                });

                if (!response.ok) {
                    throw new Error(
                        `Failed to submit authentication: ${response.status} ${response.statusText}`,
                    );
                }

                console.log("✅ POST request successful");

                // For scan: Close drawer and show success, skip deeplink redirect logic
                codeScannedDrawerOpen.set(false);
                loggedInDrawerOpen.set(true);
                startScan();
                return;
            }
            // For deeplink: Open URL with encoded URI
            // Strip path from redirectUri and append /deeplink-login
            const loginUrl = deeplinkLoginUrl(redirectUrl, {
                ename: vault.ename,
                session: get(session) as string,
                signature,
                appVersion,
                mandate: plan.mandate,
            });

            console.log(`🔗 Opening login URL: ${loginUrl.toString()}`);

            // Ensure we are on home before triggering external deeplink (non-blocking)
            goto("/main").catch((err) => {
                console.error(
                    "Failed to navigate to home before deep link:",
                    err,
                );
            });

            // Open URL in browser using tauri opener
            await openUrl(loginUrl.toString());

            // Close the auth drawer first
            codeScannedDrawerOpen.set(false);

            const deepLinkData = peekDeepLink();

            if (deepLinkData) {
                try {
                    const data = JSON.parse(deepLinkData) as DeepLinkData;
                    console.log(
                        "Deep link data found after auth completion:",
                        data,
                    );

                    if (data.type === "auth") {
                        if (
                            !data.redirect ||
                            typeof data.redirect !== "string"
                        ) {
                            console.error(
                                "Invalid redirect URL:",
                                data.redirect,
                            );
                            // Ensure auth drawer is closed before opening logged in drawer
                            codeScannedDrawerOpen.set(false);
                            loggedInDrawerOpen.set(true);
                            return;
                        }

                        try {
                            new URL(data.redirect);
                        } catch (urlError) {
                            console.error("Invalid URL format:", urlError);
                            // Ensure auth drawer is closed before opening logged in drawer
                            codeScannedDrawerOpen.set(false);
                            loggedInDrawerOpen.set(true);
                            return;
                        }

                        try {
                            window.location.href = data.redirect;
                        } catch (error1) {
                            console.log(
                                "Method 1 failed, trying method 2:",
                                error1,
                            );
                            try {
                                window.location.assign(data.redirect);
                            } catch (error2) {
                                console.log(
                                    "Method 2 failed, trying method 3:",
                                    error2,
                                );
                                try {
                                    window.location.replace(data.redirect);
                                } catch (error3) {
                                    console.log(
                                        "Method 3 failed, using fallback:",
                                        error3,
                                    );
                                    throw new Error(
                                        "All redirect methods failed",
                                    );
                                }
                            }
                        }
                        return;
                    }
                } catch (error) {
                    console.error(
                        "Error parsing deep link data for redirect:",
                        error,
                    );
                }
            } else {
                console.log("No deep link data found after auth completion");
            }

            // Ensure auth drawer is closed before opening logged in drawer
            codeScannedDrawerOpen.set(false);
            loggedInDrawerOpen.set(true);
        } catch (error) {
            console.error("Error completing authentication:", error);

            // Set user-friendly error message
            let errorMessage = m.scan_error_auth_failed();
            if (error instanceof Error) {
                if (
                    error.message.includes("network") ||
                    error.message.includes("timeout")
                ) {
                    errorMessage = m.scan_error_network();
                } else if (error.message.includes("W3ID")) {
                    errorMessage = m.scan_error_identity();
                } else if (error.message.includes("redirect")) {
                    errorMessage = m.scan_error_invalid_redirect();
                }
            }
            authError.set(errorMessage);
        } finally {
            authLoading.set(false);
        }
    }

    /** A scan that looked like ours but is not a valid auth link is shown as text. */
    function handleScannedAuthRequest(content: string) {
        try {
            handleAuthRequest(content);
        } catch {
            scannedItem.set(textItem(content));
        }
    }

    function handleAuthRequest(content: string) {
        const url = new URL(content);
        platform.set(url.searchParams.get("platform"));
        const branding = readPlatformBranding(url.searchParams);
        platformDisplayName.set(branding.name);
        platformLogo.set(branding.logo);
        const redirectUrl = new URL(url.searchParams.get("redirect") || "");
        redirect.set(url.searchParams.get("redirect"));
        session.set(url.searchParams.get("session"));
        mandateRequested.set(
            isMandateRequested(url.searchParams.get("mandate")),
        );
        hostname.set(redirectUrl.hostname);
        isSigningRequest.set(false);
        authError.set(null); // Clear any previous auth errors
        isFromScan.set(true); // Mark that this auth request came from scanning
        codeScannedDrawerOpen.set(true);
    }

    function handleSigningRequest(content: string) {
        // Clear any previous signing errors
        signingError.set(null);

        try {
            let parseableContent = content;
            if (content.startsWith("w3ds://")) {
                parseableContent = content.replace(
                    "w3ds://",
                    "https://dummy.com/",
                );
            }

            const url = new URL(parseableContent);
            signingSessionId.set(url.searchParams.get("session"));
            const base64Data = url.searchParams.get("data");
            const redirectUri = url.searchParams.get("redirect_uri");
            const platformUrl = url.searchParams.get("platform_url");

            console.log("🔍 Parsed w3ds://sign URI:", {
                session: get(signingSessionId),
                data: base64Data,
                redirect_uri: redirectUri,
                platform_url: platformUrl,
            });

            if (!get(signingSessionId) || !base64Data || !redirectUri) {
                console.error("Invalid signing request parameters:", {
                    signingSessionId: get(signingSessionId),
                    base64Data,
                    redirectUri,
                });
                signingError.set(m.scan_error_invalid_signing_request());
                return;
            }

            redirect.set(redirectUri);
            // Refresh hostname for the signing drawer's PlatformAppCard.
            // Without this it carries the value from the previous flow
            // (e.g. the last login's host) and the wrong app icon/name
            // shows up on signing modals.
            try {
                const platformHost = new URL(platformUrl ?? redirectUri)
                    .hostname;
                hostname.set(platformHost);
            } catch {
                hostname.set(null);
            }

            try {
                const decodedString = atob(base64Data);
                const decodedData: SigningData = JSON.parse(decodedString);

                if (decodedData.type === "blind-vote") {
                    handleBlindVotingRequest(
                        decodedData,
                        platformUrl,
                        redirectUri,
                    );
                    return;
                }

                signingData.set(decodedData);

                isSigningRequest.set(true);
                signingDrawerOpen.set(true);
            } catch (error) {
                console.error("Error decoding signing data:", error);
                signingError.set(m.scan_error_decode_signing());
                return;
            }
        } catch (error) {
            console.error("Error parsing signing request:", error);
            signingError.set(m.scan_error_parse_signing());
        }
    }

    function handleRevealRequest(content: string) {
        try {
            let parseableContent = content;
            if (content.startsWith("w3ds://")) {
                parseableContent = content.replace(
                    "w3ds://",
                    "https://dummy.com/",
                );
            }

            const url = new URL(parseableContent);
            const pollId = url.searchParams.get("pollId");

            console.log("🔍 Parsed w3ds://reveal URI:", {
                pollId: pollId,
            });

            if (!pollId) {
                console.error("Invalid reveal request parameters:", {
                    pollId,
                });
                return;
            }

            revealPollId.set(pollId);
            isRevealRequest.set(true);
        } catch (error) {
            console.error("Error parsing reveal request:", error);
        }
    }

    async function handleSocialBindingRequest(content: string) {
        try {
            const parseableContent = content.startsWith("w3ds://")
                ? content.replace("w3ds://", "https://dummy.com/")
                : content;
            const url = new URL(parseableContent);
            const ename = url.searchParams.get("ename");
            if (!ename) {
                console.error(
                    "[SocialBinding] missing ename param in QR:",
                    content,
                );
                return;
            }
            const normalized = ename.startsWith("@") ? ename : `@${ename}`;
            socialBindingRequesterEname.set(normalized);
            socialBindingRequesterName.set(null);
            socialBindingError.set(null);
            socialBindingSuccess.set(false);
            socialBindingRelationDescription.set("");
            socialBindingDrawerOpen.set(true);

            // Fetch the requester's display name eagerly so the drawer shows it immediately.
            try {
                const requesterVaultUri = await resolveVaultUri(normalized);
                const requesterGqlUrl = requesterVaultUri.endsWith("/graphql")
                    ? requesterVaultUri
                    : new URL("/graphql", requesterVaultUri).toString();
                console.log(
                    "[SocialBinding] fetching name for",
                    normalized,
                    "from",
                    requesterGqlUrl,
                );
                const name = await fetchNameFromVault(
                    requesterGqlUrl,
                    normalized,
                    normalized,
                );
                console.log("[SocialBinding] resolved requester name:", name);
                socialBindingRequesterName.set(name);
            } catch (err) {
                console.error(
                    "[SocialBinding] failed to fetch requester name:",
                    err,
                );
                // Show eName as fallback instead of "Unknown"
                socialBindingRequesterName.set(normalized);
            }
        } catch (err) {
            console.error("[SocialBinding] failed to parse QR:", err);
            socialBindingError.set(m.scan_error_social_parse());
        }
    }

    /**
     * socialBinding.ts carries no i18n; its user-facing refusals arrive as
     * codes and are worded here.
     */
    function socialBindingMessageFor(err: Error): string {
        if (err.message === ENAME_NOT_FOUND)
            return m.scan_error_social_ename_not_found();
        if (err.message === REGISTRY_UNAVAILABLE)
            return m.scan_error_social_create();
        return err.message;
    }

    async function handleSocialBinding() {
        const requesterEname = get(socialBindingRequesterEname);
        if (!requesterEname) return;

        socialBindingError.set(null);
        socialBindingLoading.set(true);

        try {
            const vault = await globalState.vaultController.vault;
            if (!vault?.ename) throw new Error(m.scan_error_social_no_vault());
            const signerEname = vault.ename.startsWith("@")
                ? vault.ename
                : `@${vault.ename}`;
            const normalizedRequesterEname = requesterEname.startsWith("@")
                ? requesterEname
                : `@${requesterEname}`;
            if (signerEname === normalizedRequesterEname) {
                socialBindingError.set(m.scan_error_social_self());
                return;
            }

            // 1. Resolve requester's vault URI
            const requesterVaultUri = await resolveVaultUri(requesterEname);
            const requesterGqlUrl = requesterVaultUri.endsWith("/graphql")
                ? requesterVaultUri
                : new URL("/graphql", requesterVaultUri).toString();

            // Reuse the name already fetched and shown to the user in the drawer.
            // If it's still null (race), fetch now — X-ENAME = requester to scope to their vault.
            const storedName = get(socialBindingRequesterName);
            const requesterName =
                storedName ??
                (await fetchNameFromVault(
                    requesterGqlUrl,
                    requesterEname,
                    requesterEname,
                ));
            socialBindingRequesterName.set(requesterName);

            // Single write: signer creates the doc in the REQUESTER's vault.
            // subject=@requester, data.name=requesterName, ownerSig=@signer.
            // The requester polls their own vault, finds it, and counter-signs it there.
            const parties: [string, string] = [
                signerEname,
                normalizedRequesterEname,
            ];
            const relationDescription = get(socialBindingRelationDescription);
            const doc = {
                subject: requesterEname,
                type: "social_connection",
                data: {
                    kind: "social_connection",
                    name: requesterName,
                    parties,
                    relation_description: relationDescription,
                } as Record<string, unknown>,
            };
            const payload = getCanonicalBindingDocString(doc);
            const sig = await globalState.keyService.sign(payload);

            await createSocialConnectionDoc(
                requesterGqlUrl,
                requesterEname,
                signerEname,
                requesterEname,
                requesterName,
                sig,
                parties,
                relationDescription,
            );

            // Mirror to own vault so the binding shows up in /social-bindings.
            // Failure is non-fatal — the primary write is the source of truth.
            try {
                const ownVaultUri = vault.uri;
                if (ownVaultUri) {
                    const ownGqlUrl = ownVaultUri.endsWith("/graphql")
                        ? ownVaultUri
                        : new URL("/graphql", ownVaultUri).toString();
                    const mirrorDoc = {
                        subject: signerEname,
                        type: "social_connection",
                        data: {
                            kind: "social_connection",
                            name: requesterName,
                            parties: [signerEname, normalizedRequesterEname],
                            relation_description: relationDescription,
                        } as Record<string, unknown>,
                    };
                    const mirrorPayload =
                        getCanonicalBindingDocString(mirrorDoc);
                    const mirrorSig =
                        await globalState.keyService.sign(mirrorPayload);
                    await createOwnSocialBindingMirror(
                        ownGqlUrl,
                        signerEname,
                        normalizedRequesterEname,
                        requesterName,
                        relationDescription,
                        mirrorSig,
                    );
                }
            } catch (mirrorErr) {
                console.warn(
                    "[SocialBinding] mirror write to own vault failed:",
                    mirrorErr,
                );
            }

            socialBindingSuccess.set(true);
        } catch (err) {
            console.error("[SocialBinding] failed:", err);
            socialBindingError.set(
                err instanceof Error
                    ? socialBindingMessageFor(err)
                    : m.scan_error_social_create(),
            );
        } finally {
            socialBindingLoading.set(false);
        }
    }

    function closeSocialBindingDrawer() {
        socialBindingDrawerOpen.set(false);
        socialBindingRequesterEname.set(null);
        socialBindingRequesterName.set(null);
        socialBindingError.set(null);
        socialBindingSuccess.set(false);
        socialBindingRelationDescription.set("");
        socialBindingLoading.set(false);
    }

    async function handleBlindVotingRequest(
        blindVoteData: SigningData,
        platformUrl: string | null,
        redirectUri: string | null,
    ) {
        try {
            const pollId = blindVoteData.pollId;
            if (!pollId) {
                throw new Error("No poll ID provided in blind vote data");
            }

            const pollResponse = await fetch(
                `${platformUrl}/api/polls/${pollId}`,
            );
            if (!pollResponse.ok) {
                throw new Error("Failed to fetch poll details");
            }

            const pollDetails = await pollResponse.json();

            signingData.set({
                pollId: pollId,
                pollDetails: pollDetails,
                redirect: redirectUri ?? undefined,
                sessionId: blindVoteData.sessionId,
                platform_url: platformUrl ?? undefined,
            });

            isBlindVotingRequest.set(true);
            selectedBlindVoteOption.set(null);
            signingDrawerOpen.set(true);
            blindVoteError.set(null);
        } catch (error) {
            console.error("❌ Error handling blind voting request:", error);
        }
    }

    async function handleSignVote() {
        const currentSigningData = get(signingData);
        const currentSigningSessionId = get(signingSessionId);
        if (!currentSigningData || !currentSigningSessionId) return;

        // Clear previous errors
        signingError.set(null);

        try {
            loading.set(true);

            const vault = await globalState.vaultController.vault;
            if (!vault) {
                throw new Error("No vault available for signing");
            }

            const { signature } = await authenticate(
                globalState.walletSdkAdapter,
                {
                    sessionId: currentSigningSessionId,
                    keyId: "default",
                    context: "signing",
                },
            );

            if (!vault.ename) {
                throw new Error("Failed to get W3ID");
            }

            const signedPayload = {
                sessionId: currentSigningSessionId,
                signature,
                w3id: vault.ename,
                message: currentSigningSessionId,
            };

            const redirectUri = get(redirect);

            if (!redirectUri) {
                throw new Error("No redirect URI available");
            }

            const response = await fetch(redirectUri, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(signedPayload),
            });

            if (!response.ok) {
                throw new Error("Failed to submit signed payload");
            }

            if (get(scanning)) {
                cancelScan();
            }
            showSigningSuccess.set(true);

            const deepLinkData = peekDeepLink();
            if (deepLinkData) {
                try {
                    const data = JSON.parse(deepLinkData) as DeepLinkData;
                    if (data.type === "sign") {
                        console.log("Signing completed via deep link");
                        startScan();
                        return;
                    }
                } catch (error) {
                    console.error("Error parsing deep link data:", error);
                }
            }
        } catch (error) {
            console.error("Error signing vote:", error);

            // Set user-friendly error message
            let errorMessage = m.scan_error_sign_failed();
            if (error instanceof Error) {
                if (
                    error.message.includes("vault") ||
                    error.message.includes("W3ID")
                ) {
                    errorMessage = m.scan_error_identity();
                } else if (
                    error.message.includes("network") ||
                    error.message.includes("fetch")
                ) {
                    errorMessage = m.scan_error_network();
                } else if (error.message.includes("redirect")) {
                    errorMessage = m.scan_error_no_destination();
                } else if (
                    error.message.includes("submit") ||
                    error.message.includes("payload")
                ) {
                    errorMessage = m.scan_error_submit_signature();
                }
            }
            signingError.set(errorMessage);
        } finally {
            loading.set(false);
        }
    }

    async function handleBlindVote() {
        console.log("🔍 DEBUG: handleBlindVote called");
        const currentSelectedOption = get(selectedBlindVoteOption);
        const currentSigningData = get(signingData);
        console.log(
            "🔍 DEBUG: selectedBlindVoteOption:",
            currentSelectedOption,
        );
        console.log("🔍 DEBUG: signingData:", currentSigningData);
        console.log(
            "🔍 DEBUG: isBlindVotingRequest:",
            get(isBlindVotingRequest),
        );

        blindVoteError.set(null);
        isSubmittingBlindVote.set(true);

        if (
            currentSelectedOption === null ||
            !currentSigningData ||
            !currentSigningData.pollId ||
            !currentSigningData.pollDetails
        ) {
            const errorMsg = "No vote option selected or poll details missing";
            console.error("❌ Validation failed:", errorMsg);
            console.error("❌ selectedBlindVoteOption:", currentSelectedOption);
            console.error(
                "❌ selectedBlindVoteOption === null:",
                currentSelectedOption === null,
            );
            console.error("❌ signingData:", currentSigningData);
            blindVoteError.set(errorMsg);
            isSubmittingBlindVote.set(false);
            return;
        }

        const pollId = currentSigningData.pollId;
        const pollDetails = currentSigningData.pollDetails;

        try {
            const vault = await globalState.vaultController.vault;
            if (!vault) {
                throw new Error("No vault available for blind voting");
            }

            await globalState.keyService.ensureKey();

            const voterPublicKey = vault.ename;
            if (!voterPublicKey) {
                throw new Error("Failed to get W3ID");
            }
            console.log("🔑 Voter W3ID retrieved:", voterPublicKey);

            const { VotingSystem } = await import("blindvote");

            const voterId = vault.ename?.startsWith("@")
                ? vault.ename.slice(1)
                : vault.ename;
            console.log("🔍 DEBUG: Using voter ID:", voterId);

            const platformUrl = currentSigningData.platform_url;
            if (!platformUrl) {
                throw new Error("Platform URL not provided in signing data");
            }

            console.log("🔍 DEBUG: Checking if user has already voted...");
            const voteStatusResponse = await axios.get(
                `${platformUrl}/api/polls/${pollId}/vote?userId=${voterId}`,
            );

            console.log(
                "🔍 DEBUG: Vote status response:",
                voteStatusResponse.data,
            );

            if (voteStatusResponse.data !== null) {
                throw new Error(m.scan_error_already_voted());
            }

            console.log(
                "🔍 DEBUG: User has not voted yet, proceeding with registration",
            );

            console.log("🔍 DEBUG: Registering voter on backend:", voterId);
            const registerResponse = await axios.post(
                `${platformUrl}/api/votes/${pollId}/register`,
                {
                    voterId: voterId,
                },
            );

            if (
                registerResponse.status < 200 ||
                registerResponse.status >= 300
            ) {
                throw new Error("Failed to register voter on backend");
            }
            console.log("🔍 DEBUG: Voter registered on backend successfully");

            console.log("🔍 DEBUG: Generating vote data locally...");

            const electionConfig = {
                id: pollId,
                title: pollDetails.title,
                description: "",
                options: pollDetails.options.map(
                    (_option: string, index: number) => `option_${index}`,
                ),
                maxVotes: 1,
                allowAbstain: false,
            };

            console.log("🔍 DEBUG: Created electionConfig:", electionConfig);

            const votingSystem = new VotingSystem();
            votingSystem.createElection(pollId, pollId, electionConfig.options);

            console.log("🔍 DEBUG: Registering voter locally:", voterId);
            votingSystem.registerVoter(voterId, pollId, pollId);

            const optionId = `option_${currentSelectedOption}`;
            console.log("🔍 DEBUG: Generating vote data for option:", optionId);

            const voteData = votingSystem.generateVoteData(
                voterId,
                pollId,
                pollId,
                optionId,
            );

            const commitments = voteData.commitments;
            const anchors = voteData.anchors;

            const hexCommitments: Record<string, string> = {};
            const hexAnchors: Record<string, string> = {};

            for (const [commitmentOptionId, commitment] of Object.entries(
                commitments,
            )) {
                hexCommitments[commitmentOptionId] = Array.from(commitment)
                    .map((b) => b.toString(16).padStart(2, "0"))
                    .join("");
            }

            for (const [anchorOptionId, anchor] of Object.entries(anchors)) {
                hexAnchors[anchorOptionId] = Array.from(anchor)
                    .map((b) => b.toString(16).padStart(2, "0"))
                    .join("");
            }

            const localVoteData = {
                pollId: pollId,
                voterId: voterId,
                optionId: `option_${currentSelectedOption}`,
                chosenOption: currentSelectedOption,
                optionText: pollDetails.options[currentSelectedOption],
                commitments: commitments,
                anchors: anchors,
                timestamp: new Date().toISOString(),
            };

            const jsonString = JSON.stringify(localVoteData, (key, value) => {
                if (typeof value === "bigint") {
                    return value.toString();
                }
                return value;
            });

            localStorage.setItem(`blindVote_${pollId}`, jsonString);

            const payload = {
                pollId: pollId,
                voterId: voterId,
                commitments: hexCommitments,
                anchors: hexAnchors,
                sessionId: currentSigningData.sessionId,
                userW3id: vault?.ename || "",
            };

            console.log("🔍 DEBUG: Original commitments:", commitments);
            console.log("🔍 DEBUG: Original anchors:", anchors);
            console.log("🔍 DEBUG: Hex commitments:", hexCommitments);
            console.log("🔍 DEBUG: Hex anchors:", hexAnchors);
            console.log(
                "🔗 Submitting blind vote to API:",
                currentSigningData.redirect,
            );
            console.log("📦 Payload:", payload);

            const apiPayload = JSON.stringify(payload, (key, value) => {
                if (typeof value === "bigint") {
                    return value.toString();
                }
                return value;
            });

            const redirectUrl = currentSigningData.redirect?.startsWith("http")
                ? currentSigningData.redirect
                : `${currentSigningData.platform_url ?? ""}${
                      currentSigningData.redirect || ""
                  }`;

            if (!redirectUrl) {
                throw new Error("Redirect URL not provided");
            }

            console.log("🔍 DEBUG: Final redirect URL:", redirectUrl);
            console.log("🔍 Submitting blind vote to:", redirectUrl);

            const response = await axios.post(redirectUrl, apiPayload, {
                headers: {
                    "Content-Type": "application/json",
                },
            });

            if (response.status >= 200 && response.status < 300) {
                console.log("✅ Blind vote submitted successfully");

                blindVoteError.set(null);
                isSubmittingBlindVote.set(false);

                if (get(scanning)) {
                    cancelScan();
                }
                showSigningSuccess.set(true);
            } else {
                console.error("❌ Failed to submit blind vote");
                blindVoteError.set(m.scan_error_submit_blind_vote());
            }
        } catch (error) {
            console.error("❌ Error submitting blind vote:", error);
            blindVoteError.set(
                error instanceof Error
                    ? error.message
                    : m.scan_error_blind_vote_unknown(),
            );
            isSubmittingBlindVote.set(false);
        } finally {
            isSubmittingBlindVote.set(false);
        }
    }

    async function handleRevealVote() {
        const currentPollId = get(revealPollId);
        if (!currentPollId) return;

        try {
            isRevealingVote.set(true);
            revealError.set(null);

            const vault = await globalState.vaultController.vault;
            if (!vault) {
                throw new Error("No vault available for revealing vote");
            }

            const storedVoteKey = `blindVote_${currentPollId}`;
            console.log(
                "🔍 Debug: Looking for localStorage key:",
                storedVoteKey,
            );

            const storedVoteData = localStorage.getItem(storedVoteKey);
            console.log("🔍 Debug: Raw storedVoteData:", storedVoteData);

            if (!storedVoteData) {
                throw new Error(m.scan_error_no_blind_vote());
            }

            // Only the parse belongs in this try: everything after it throws
            // errors of its own that the outer catch already surfaces.
            let parsedVoteData: Record<string, unknown>;
            try {
                console.log("🔍 Debug: Attempting to parse JSON...");
                parsedVoteData = JSON.parse(storedVoteData) as Record<
                    string,
                    unknown
                >;
            } catch (parseError) {
                console.error("❌ JSON Parse Error Details:", parseError);
                console.error(
                    "❌ Raw data that failed to parse:",
                    storedVoteData,
                );
                throw new Error(m.scan_error_parse_vote());
            }
            console.log(
                "🔍 Debug: Successfully parsed vote data:",
                parsedVoteData,
            );

            const storedVoterId =
                (parsedVoteData.voterId as string | null)?.replace(/^@/, "") ??
                "";
            const currentVoterId = vault.ename?.replace(/^@/, "") ?? "";

            if (storedVoterId !== currentVoterId) {
                throw new Error(m.scan_error_vote_not_yours());
            }

            const chosenOption =
                (parsedVoteData.optionText as string | undefined) ||
                (typeof parsedVoteData.chosenOption === "number"
                    ? m.scan_vote_option_n({
                          number: (parsedVoteData.chosenOption as number) + 1,
                      })
                    : m.scan_vote_unknown_option());

            revealedVoteData.set({
                chosenOption: chosenOption,
                pollId: currentPollId,
                voterId: vault.ename,
            });

            revealSuccess.set(true);
        } catch (error) {
            console.error("❌ Error revealing vote:", error);
            revealError.set(
                error instanceof Error
                    ? error.message
                    : m.scan_error_reveal_failed(),
            );
        } finally {
            isRevealingVote.set(false);
        }
    }

    async function closeDrawer() {
        if (get(scanning)) {
            await cancelScan();
        }

        codeScannedDrawerOpen.set(false);
        loggedInDrawerOpen.set(false);
        signingDrawerOpen.set(false);
        isBlindVotingRequest.set(false);
        selectedBlindVoteOption.set(null);
        signingData.set(null);
        signingSessionId.set(null);
        showSigningSuccess.set(false);
    }

    async function handleSuccessOkay() {
        if (get(scanning)) {
            await cancelScan();
        }

        showSigningSuccess.set(false);
        signingDrawerOpen.set(false);
        isBlindVotingRequest.set(false);
        selectedBlindVoteOption.set(null);
        signingData.set(null);
        signingSessionId.set(null);

        await goto("/main");
    }

    function setCodeScannedDrawerOpen(value: boolean) {
        codeScannedDrawerOpen.set(value);
        // Clear auth error when drawer is closed
        if (!value) {
            authError.set(null);
        }
    }

    function setLoggedInDrawerOpen(value: boolean) {
        loggedInDrawerOpen.set(value);
    }

    function setSigningDrawerOpen(value: boolean) {
        signingDrawerOpen.set(value);
        // Clear signing error when drawer is closed
        if (!value) {
            signingError.set(null);
        }
    }

    function setRevealRequestOpen(value: boolean) {
        isRevealRequest.set(value);
    }

    function handleBlindVoteSelection(value: number | null) {
        selectedBlindVoteOption.set(value);
    }

    async function handleDeepLinkData(data: DeepLinkData) {
        try {
            console.log("Handling deep link data:", data);
            console.log("Data type:", data.type);
            console.log("Platform:", data.platform);
            console.log("Session:", data.session);
            console.log("Redirect:", data.redirect);
            console.log("Redirect URI:", data.redirect_uri);

            // Ensure globalState is available
            if (!globalState) {
                console.error(
                    "GlobalState not available, cannot handle deep link",
                );
                return;
            }

            if (
                data.type === "auth" &&
                (get(codeScannedDrawerOpen) || get(loggedInDrawerOpen))
            ) {
                console.log(
                    "Auth request already in progress, ignoring duplicate",
                );
                return;
            }
            if (data.type === "sign" && get(signingDrawerOpen)) {
                console.log(
                    "Signing request already in progress, ignoring duplicate",
                );
                return;
            }
            if (data.type === "reveal" && get(isRevealRequest)) {
                console.log(
                    "Reveal request already in progress, ignoring duplicate",
                );
                return;
            }

            if (data.type === "auth") {
                console.log("Handling auth deep link");

                // Close all other modals first
                signingDrawerOpen.set(false);
                loggedInDrawerOpen.set(false);
                isRevealRequest.set(false);

                platform.set(data.platform ?? null);
                platformDisplayName.set(cleanPlatformName(data.name));
                platformLogo.set(cleanPlatformLogo(data.logo));
                session.set(data.session ?? null);
                redirect.set(data.redirect ?? null);
                mandateRequested.set(isMandateRequested(data.mandate));

                try {
                    hostname.set(new URL(data.redirect || "").hostname);
                } catch (error) {
                    console.error("Error parsing redirect URL:", error);
                    hostname.set("unknown");
                }

                isSigningRequest.set(false);
                authError.set(null); // Clear any previous auth errors
                isFromScan.set(false); // Mark that this auth request came from deeplink
                codeScannedDrawerOpen.set(true);
            } else if (data.type === "sign") {
                console.log("Handling signing deep link");

                // Close all other modals first
                codeScannedDrawerOpen.set(false);
                loggedInDrawerOpen.set(false);
                isRevealRequest.set(false);

                signingSessionId.set(data.session ?? null);
                const base64Data = data.data;
                const redirectUri = data.redirect_uri;

                if (get(signingSessionId) && base64Data && redirectUri) {
                    redirect.set(redirectUri);
                    signingError.set(null); // Clear any previous signing errors

                    // Refresh hostname so the signing drawer picks the
                    // right app icon. Prefer platform_url when present
                    // (it's the actual app host); fall back to the
                    // redirect URI.
                    try {
                        let parsedPayload: { platformUrl?: string } | null =
                            null;
                        try {
                            parsedPayload = JSON.parse(atob(base64Data));
                        } catch {
                            parsedPayload = null;
                        }
                        const candidate =
                            parsedPayload?.platformUrl ?? redirectUri;
                        hostname.set(new URL(candidate).hostname);
                    } catch (error) {
                        console.error(
                            "Error parsing platform/redirect URL for hostname:",
                            error,
                        );
                        hostname.set("unknown");
                    }

                    try {
                        const decodedString = atob(base64Data);
                        const parsedSigningData = JSON.parse(
                            decodedString,
                        ) as SigningData;
                        console.log("Decoded signing data:", parsedSigningData);

                        if (
                            parsedSigningData &&
                            parsedSigningData.type === "blind-vote"
                        ) {
                            console.log(
                                "🔍 Blind voting request detected in sign deep link",
                            );

                            isBlindVotingRequest.set(true);
                            selectedBlindVoteOption.set(null);
                            signingDrawerOpen.set(true);
                            blindVoteError.set(null);

                            const platformUrlCandidate =
                                parsedSigningData?.platformUrl?.trim();

                            if (!platformUrlCandidate) {
                                const errorMessage =
                                    "Missing platform URL in signing data and no PUBLIC_PLATFORM_URL configured.";
                                blindVoteError.set(errorMessage);
                                throw new Error(errorMessage);
                            }

                            let platformUrl: string;
                            try {
                                // Validate the URL and normalize trailing slashes for consistent API calls.
                                const validatedUrl = new URL(
                                    platformUrlCandidate,
                                );
                                platformUrl = validatedUrl
                                    .toString()
                                    .replace(/\/+$/, "");
                            } catch (error) {
                                const message =
                                    error instanceof Error
                                        ? error.message
                                        : String(error);
                                const errorMessage = `Invalid platform URL "${platformUrlCandidate}": ${message}`;
                                blindVoteError.set(
                                    "Invalid platform URL in signing request.",
                                );
                                throw new Error(errorMessage);
                            }

                            signingData.set({
                                pollId: parsedSigningData?.pollId,
                                sessionId: parsedSigningData?.sessionId,
                                platform_url: platformUrl,
                                redirect: redirectUri,
                                pollDetails: {
                                    title: m.scan_poll_loading_title(),
                                    creatorName: m.common_loading(),
                                    options: [m.common_loading()],
                                },
                            });

                            try {
                                const pollResponse = await fetch(
                                    `${platformUrl}/api/polls/${get(signingData)?.pollId}`,
                                );
                                if (pollResponse.ok) {
                                    const pollDetails =
                                        await pollResponse.json();
                                    signingData.update((prev) =>
                                        prev
                                            ? {
                                                  ...prev,
                                                  pollDetails,
                                              }
                                            : prev,
                                    );
                                    console.log(
                                        "✅ Poll details fetched:",
                                        pollDetails,
                                    );
                                }
                            } catch (error) {
                                console.error(
                                    "Failed to fetch poll details:",
                                    error,
                                );
                                blindVoteError.set(m.scan_error_load_poll());
                            }

                            return;
                        }

                        signingData.set(parsedSigningData);
                        isSigningRequest.set(true);
                        signingDrawerOpen.set(true);
                    } catch (error) {
                        console.error("Error decoding signing data:", error);
                        return;
                    }
                }
            } else if (data.type === "reveal") {
                console.log("Handling reveal deep link");

                // Close all other modals first
                codeScannedDrawerOpen.set(false);
                loggedInDrawerOpen.set(false);
                signingDrawerOpen.set(false);

                const pollId = data.pollId;

                if (pollId) {
                    console.log("🔍 Reveal request for poll:", pollId);

                    revealError.set(null); // Clear any previous reveal errors
                    revealPollId.set(pollId);
                    isRevealRequest.set(true);
                } else {
                    console.error("Missing pollId in reveal request");
                    revealError.set(m.scan_error_invalid_reveal());
                }
            }
        } catch (error) {
            console.error("Error in handleDeepLinkData:", error);
        }
    }

    async function initialize() {
        console.log("Scan QR page mounted, checking authentication...");

        try {
            const vault = await globalState.vaultController.vault;
            if (!vault) {
                console.log("User not authenticated, redirecting to login");
                await goto("/login");
                return () => {};
            }
            console.log(
                "User authenticated, proceeding with scan functionality",
            );
        } catch (error) {
            console.log("Authentication check failed, redirecting to login");
            await goto("/login");
            return () => {};
        }

        console.log("Scan QR page mounted, checking for deep link data...");

        const deepLinkHandler = (event: Event) => {
            const customEvent = event as CustomEvent<DeepLinkData>;
            const detail = (customEvent.detail ?? {}) as DeepLinkData;
            console.log("Received deepLinkReceived event:", detail);
            void handleDeepLinkData(detail);
        };

        const authHandler = (event: Event) => {
            const customEvent = event as CustomEvent<Record<string, unknown>>;
            console.log("Received deepLinkAuth event:", customEvent.detail);
            void handleDeepLinkData({
                type: "auth",
                ...(customEvent.detail ?? {}),
            } as DeepLinkData);
        };

        const signHandler = (event: Event) => {
            const customEvent = event as CustomEvent<Record<string, unknown>>;
            console.log("Received deepLinkSign event:", customEvent.detail);
            void handleDeepLinkData({
                type: "sign",
                ...(customEvent.detail ?? {}),
            } as DeepLinkData);
        };

        window.addEventListener("deepLinkReceived", deepLinkHandler);
        window.addEventListener("deepLinkAuth", authHandler);
        window.addEventListener("deepLinkSign", signHandler);

        const deepLinkData = peekDeepLink();

        if (deepLinkData) {
            console.log("Found deep link data:", deepLinkData);
            try {
                const data = JSON.parse(deepLinkData) as DeepLinkData;
                console.log("Parsed deep link data:", data);
                await handleDeepLinkData(data);
            } catch (error) {
                console.error("Error parsing deep link data:", error);
            } finally {
                clearDeepLink();
            }
        } else {
            console.log("No deep link data found, starting normal scanning");
            startScan();
        }

        return () => {
            window.removeEventListener("deepLinkReceived", deepLinkHandler);
            window.removeEventListener("deepLinkAuth", authHandler);
            window.removeEventListener("deepLinkSign", signHandler);
        };
    }

    return {
        stores: {
            platform,
            platformDisplayName,
            platformLogo,
            hostname,
            session,
            codeScannedDrawerOpen,
            loggedInDrawerOpen,
            scannedItem,
            signingDrawerOpen,
            scannedData,
            scanning,
            loading,
            redirect,
            signingSessionId,
            signingData,
            isSigningRequest,
            showSigningSuccess,
            isBlindVotingRequest,
            selectedBlindVoteOption,
            blindVoteError,
            isSubmittingBlindVote,
            isRevealRequest,
            revealPollId,
            revealError,
            isRevealingVote,
            revealSuccess,
            revealedVoteData,
            authError,
            signingError,
            authLoading,
            isFromScan,
            cameraPermissionDenied,
            socialBindingDrawerOpen,
            socialBindingRequesterEname,
            socialBindingRequesterName,
            socialBindingLoading,
            socialBindingError,
            socialBindingSuccess,
            socialBindingRelationDescription,
        },
        actions: {
            startScan,
            cancelScan,
            handleAuth,
            handleBlindVote,
            handleSignVote,
            handleRevealVote,
            handleSuccessOkay,
            closeDrawer,
            setCodeScannedDrawerOpen,
            setLoggedInDrawerOpen,
            setSigningDrawerOpen,
            setRevealRequestOpen,
            handleBlindVoteSelection,
            handleAuthRequest,
            handleSigningRequest,
            handleRevealRequest,
            handleDeepLinkData,
            handleBlindVotingRequest,
            initialize,
            retryPermission,
            handleOpenSettings,
            handleSocialBindingRequest,
            handleSocialBinding,
            closeSocialBindingDrawer,
        },
    };
}
