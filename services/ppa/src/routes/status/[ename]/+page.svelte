<script lang="ts">
import { invalidateAll } from "$app/navigation";
import Logo from "$lib/Logo.svelte";
import StatusPill from "$lib/StatusPill.svelte";

let { data } = $props();

const steps = [
    { id: "received", label: "Received" },
    { id: "reviewing", label: "Automated review" },
    { id: "decided", label: "Decision" },
] as const;

// "human" sits at the review step: received, and with a person now.
let current = $derived(
    data.stage === "decided" ? 2 : data.stage === "received" ? 0 : 1,
);
let pending = $derived(data.stage === "received" || data.stage === "reviewing");

// Keep the page live while the review runs, so nobody has to refresh.
$effect(() => {
    if (!pending) return;
    const timer = setInterval(() => invalidateAll(), 5000);
    return () => clearInterval(timer);
});
</script>

<svelte:head>
    <title>{data.name} · Application status</title>
</svelte:head>

<div class="mx-auto max-w-2xl py-12">
    <div class="flex items-center gap-2.5">
        <Logo />
        <span class="text-sm font-semibold text-ink">Post Platforms Association</span>
    </div>

    <p class="eyebrow mt-10">Application status</p>
    <h1 class="mt-2 text-3xl font-semibold text-ink">{data.name}</h1>
    {#if data.version}
        <p class="mt-1 font-mono text-xs text-faint">{data.ename} · {data.version}</p>
    {/if}

    <ol class="mt-8 grid grid-cols-3 gap-3" aria-label="Progress">
        {#each steps as step, i (step.id)}
            <li class="flex flex-col gap-2">
                <span
                    class="h-1.5 rounded-full {i < current
                        ? 'bg-brand'
                        : i === current
                          ? pending
                              ? 'animate-pulse bg-brand'
                              : 'bg-brand'
                          : 'bg-line'}"
                ></span>
                <span
                    class="text-xs font-medium {i <= current ? 'text-ink' : 'text-faint'}"
                    aria-current={i === current ? "step" : undefined}
                >
                    {step.label}
                </span>
            </li>
        {/each}
    </ol>

    <div class="card mt-8 p-6">
        {#if data.stage === "received"}
            <p class="font-semibold text-ink">Your application is in the queue</p>
            <p class="mt-1.5 text-sm text-muted">
                The automated review starts within a minute or two. This page
                updates by itself.
            </p>
        {:else if data.stage === "reviewing"}
            <p class="font-semibold text-ink">Reviewing your release</p>
            <p class="mt-1.5 text-sm text-muted">
                We're reading the signed release against the W3DS rules and
                checking that the app answers. This usually takes a few
                minutes, and this page updates by itself.
            </p>
        {:else if data.stage === "human"}
            <p class="font-semibold text-ink">A reviewer will take it from here</p>
            <p class="mt-1.5 text-sm text-muted">
                Your application is with the PPA reviewers. Their decision will
                appear here and in the W3DS tab in GitW3.
            </p>
        {:else if data.decision}
            <div class="flex items-center justify-between gap-4">
                <p class="font-semibold text-ink">
                    {data.decision.decision === "granted"
                        ? `Accredited at ${data.decision.level}`
                        : "Not accredited yet"}
                </p>
                <StatusPill decision={data.decision.decision} level={data.decision.level} />
            </div>
            <p class="mt-1 text-xs text-faint">
                {data.decision.automated ? "Automated review" : "PPA reviewer"} ·
                {new Date(data.decision.createdAt).toLocaleString()}
            </p>
            <p class="mt-4 text-sm leading-relaxed whitespace-pre-wrap text-body">
                {data.decision.statement}
            </p>
        {/if}
    </div>
</div>
