<script lang="ts">
import { m } from "$lib/i18n";
import { BottomSheet } from "$lib/ui";
import * as Button from "$lib/ui/Button";
import { Copy01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/svelte";
import { openUrl } from "@tauri-apps/plugin-opener";
import { onDestroy } from "svelte";
import type {
    ScannedFieldLabel,
    ScannedItem,
    ScannedKind,
} from "../scannedItem";

interface IScannedItemDrawerProps {
    /** The scanned QR to show, or null when the sheet is closed. */
    item: ScannedItem | null;
    onClose: () => void;
}

const { item, onClose }: IScannedItemDrawerProps = $props();

const titles: Record<ScannedKind, () => string> = {
    link: m.scan_result_title_link,
    phone: m.scan_result_title_phone,
    sms: m.scan_result_title_sms,
    email: m.scan_result_title_email,
    location: m.scan_result_title_location,
    wifi: m.scan_result_title_wifi,
    contact: m.scan_result_title_contact,
    text: m.scan_result_title_text,
};

// Kinds without an entry have no action to offer, only their content.
const actions: Partial<Record<ScannedKind, () => string>> = {
    link: m.scan_result_action_link,
    phone: m.scan_result_action_phone,
    sms: m.scan_result_action_sms,
    email: m.scan_result_action_email,
    location: m.scan_result_action_location,
};

const labels: Record<ScannedFieldLabel, () => string> = {
    network: m.scan_result_field_network,
    password: m.scan_result_field_password,
    security: m.scan_result_field_security,
    name: m.scan_result_field_name,
    phone: m.scan_result_field_phone,
    email: m.scan_result_field_email,
    organization: m.scan_result_field_organization,
};

// Index of the row just copied, for a brief inline confirmation.
let copiedIndex = $state<number | null>(null);
let resetTimer: ReturnType<typeof setTimeout> | undefined;

async function copy(value: string, index: number) {
    try {
        await navigator.clipboard.writeText(value);
        copiedIndex = index;
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
            copiedIndex = null;
        }, 2000);
    } catch (error) {
        console.error("Failed to copy scanned content:", error);
    }
}

function open(url: string) {
    openUrl(url).catch((error) =>
        console.error("Failed to open scanned content:", error),
    );
}

onDestroy(() => clearTimeout(resetTimer));
</script>

{#if item}
    {@const action = actions[item.kind]}
    <BottomSheet
        isOpen={true}
        onOpenChange={(value) => {
            if (!value) onClose();
        }}
        aria-labelledby="scanned-item-title"
    >
        <h4
            id="scanned-item-title"
            class="text-xl font-bold text-black-900 text-center"
        >
            {titles[item.kind]()}
        </h4>

        <div class="flex flex-col gap-2">
            {#each item.fields as field, index}
                <div class="rounded-xl bg-gray-50 border border-gray-200 p-4">
                    <div class="flex items-center justify-between gap-2">
                        <p class="text-xs text-black-500">
                            {field.label ? labels[field.label]() : ""}
                        </p>
                        {#if copiedIndex === index}
                            <span
                                class="text-xs font-medium text-success-900"
                                aria-live="polite"
                            >
                                {m.copyable_copied()}
                            </span>
                        {/if}
                    </div>
                    <div class="flex items-start justify-between gap-3">
                        {#if field.href}
                            <button
                                type="button"
                                onclick={() => open(field.href ?? "")}
                                class="text-left text-sm font-medium text-primary underline break-all flex-1 min-w-0"
                            >
                                {field.value}
                            </button>
                        {:else}
                            <p
                                class="text-sm font-medium text-black-900 break-all whitespace-pre-wrap flex-1 min-w-0"
                            >
                                {field.value}
                            </p>
                        {/if}
                        <button
                            type="button"
                            onclick={() => copy(field.value, index)}
                            aria-label={m.scan_result_copy_aria()}
                            class="shrink-0 text-black-500 active:opacity-60"
                        >
                            <HugeiconsIcon
                                icon={Copy01Icon}
                                size={18}
                                strokeWidth={2}
                            />
                        </button>
                    </div>
                </div>
            {/each}
        </div>

        <div class="flex w-full flex-col gap-3 pt-2">
            {#if action && item.openUrl}
                <Button.Action
                    class="w-full"
                    callback={() => open(item.openUrl ?? "")}
                >
                    {action()}
                </Button.Action>
            {/if}
            <Button.Action variant="soft" class="w-full" callback={onClose}>
                {m.common_close()}
            </Button.Action>
        </div>
    </BottomSheet>
{/if}
