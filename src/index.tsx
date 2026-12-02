/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { findGroupChildrenByChildId, type NavContextMenuPatchCallback } from "@api/ContextMenu";
import ErrorBoundary from "@components/ErrorBoundary";
import { Logger } from "@utils/Logger";
import definePlugin, { type PluginNative, ReporterTestable } from "@utils/types";
import * as WebpackCommon from "@webpack/common";
import { Menu, React, showToast } from "@webpack/common";
import type { ComponentType } from "react";

import {
    apiBase,
    findGifUrlInText,
    formatHttpFailure,
    isUploadableMediaUrl,
    resolveGifSourceUrl
} from "./api";
import { clearStoredUploadToken, getStoredUploadToken, settings } from "./ConnectionSettings";
import { CatGIFsPicker, type ExpressionPickerTabProps } from "./GifPicker";
import managedStyle from "./styles.css?managed";
import { convertVideoBytesToGif } from "./videoToGif";
import { downloadWebMedia } from "./web";

const CATGIFS_VIEW = "catgifs";
const SHARE_PAGE_HOST_RE = /^(?:www\.)?(?:klipy|tenor|giphy)\.com$/i;
const PICKER_URL_KEYS = ["gif_src", "gifSrc", "src", "itemSrc", "itemHref", "url", "href", "link"] as const;
const Native = VencordNative?.pluginHelpers?.CatGIFs as PluginNative<typeof import("./native")> | undefined;
const logger = new Logger("CatGIFs");
const activeUploads = new Set<string>();

interface ModernToastOptions {
    text: string;
    variant?: "success" | "critical";
}

type CrossClientShowToast =
    | ((message: string, type: "success" | "failure" | "message") => void)
    | ((options: ModernToastOptions) => void);

const crossClientShowToast: CrossClientShowToast = showToast;

interface ContextMediaAttachment {
    url?: string;
    proxy_url?: string;
    content_type?: string;
}

interface ContextMediaEmbed {
    url?: string;
    image?: { url?: string; proxyURL?: string };
    video?: { url?: string; proxyURL?: string };
    thumbnail?: { url?: string; proxyURL?: string };
}

interface ContextMessage {
    content?: string;
    attachments?: ContextMediaAttachment[];
    embeds?: ContextMediaEmbed[];
    messageSnapshots?: Array<{ message?: ContextMessage }>;
}

interface MessageContextProps {
    favoriteableType?: string;
    gif_src?: unknown;
    gifSrc?: unknown;
    src?: unknown;
    url?: unknown;
    href?: unknown;
    link?: unknown;
    itemSrc?: unknown;
    itemHref?: unknown;
    gif?: Record<string, unknown>;
    item?: Record<string, unknown>;
    mediaItem?: { url?: unknown; proxyUrl?: unknown; contentType?: unknown };
    attachment?: ContextMediaAttachment;
    message?: ContextMessage;
}

function CatIcon({ className }: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="currentColor"
            className={className}
            aria-hidden="true"
        >
            <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M12 3c-1.15 0-2.24.22-3.22.62L5.3 1.3a1 1 0 0 0-1.55.83v6.22A8.96 8.96 0 0 0 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-1.29-.27-2.52-.75-3.65V2.13a1 1 0 0 0-1.55-.83l-3.48 2.32A8.96 8.96 0 0 0 12 3Zm-3.25 8a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5Zm6.5 0a1.25 1.25 0 1 1 0 2.5 1.25 1.25 0 0 1 0-2.5Zm-3.25 3.25c.69 0 1.25.45 1.25 1 0 .41-.31.77-.75.92v.58a.5.5 0 0 1-1 0v-.58c-.44-.15-.75-.51-.75-.92 0-.55.56-1 1.25-1Z"
            />
        </svg>
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function isSharePageUrl(resolvedUrl: string): boolean {
    try {
        return SHARE_PAGE_HOST_RE.test(new URL(resolvedUrl).hostname);
    } catch {
        return false;
    }
}

function notifyUpload(message: string, type: "success" | "failure" | "info") {
    try {
        if ("Toasts" in WebpackCommon) {
            const legacyType = type === "info" ? "message" : type;
            (crossClientShowToast as (text: string, kind: "success" | "failure" | "message") => void)(message, legacyType);
        } else if (type === "info") {
            (crossClientShowToast as (options: ModernToastOptions) => void)({ text: message });
        } else {
            (crossClientShowToast as (options: ModernToastOptions) => void)({
                text: message,
                variant: type === "success" ? "success" : "critical"
            });
        }
    } catch (error) {
        logger.error("Could not show upload notification:", error);
    }
}

async function submitGifToServer(
    base: URL,
    token: string,
    bytes: Uint8Array,
    fileName: string,
    contentType: string
): Promise<{ ok: boolean; status: number; error?: string }> {
    if (Native?.uploadGifBytes) {
        return Native.uploadGifBytes(base.origin, token, bytes, fileName, contentType);
    }

    const form = new FormData();
    form.append("file", new File([new Uint8Array(bytes)], fileName, { type: contentType }));

    const response = await fetch(new URL("/api/equicord/uploads", base), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(30_000)
    });
    const payload: unknown = await response.json().catch(() => ({}));
    const result: Record<string, unknown> = isRecord(payload) ? payload : {};
    if (!response.ok) {
        return {
            ok: false,
            status: response.status,
            error: typeof result.error === "string"
                ? result.error
                : formatHttpFailure(response.status, "CatGIFs could not accept this GIF.")
        };
    }
    return { ok: true, status: response.status };
}

async function uploadGif(urlValue: string) {
    const resolved = resolveGifSourceUrl(urlValue);
    if (!resolved) {
        notifyUpload("This media link is not supported.", "failure");
        return;
    }
    if (activeUploads.has(resolved)) {
        notifyUpload("Already uploading this GIF to CatGIFs.", "info");
        return;
    }

    activeUploads.add(resolved);
    try {
        const base = apiBase(settings.plain.apiEndpoint);
        if (!base) {
            notifyUpload("Set API Base URL to catgifs.marni.cc or a localhost address first.", "failure");
            return;
        }
        const token = await getStoredUploadToken(base);
        if (!token) {
            notifyUpload("Connect CatGIFs in plugin settings first.", "failure");
            return;
        }

        notifyUpload("Uploading GIF to CatGIFs…", "info");
        const media = Native?.downloadGifMedia
            ? await Native.downloadGifMedia(resolved)
            : await downloadWebMedia(new URL(resolved));
        if (!media.success) throw new Error(media.error);

        let bytes: Uint8Array = new Uint8Array(media.bytes);
        let { contentType } = media;
        let fileName = media.fileName.replaceAll(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "discord-gif.gif";

        if (contentType.startsWith("video/")) {
            notifyUpload("Converting video to GIF…", "info");
            bytes = await convertVideoBytesToGif(bytes, contentType);
            contentType = "image/gif";
            fileName = `${fileName.replace(/\.[a-z0-9]{1,6}$/i, "") || "discord-gif"}.gif`;
        } else if (!/\.gif$/i.test(fileName) && contentType === "image/gif") {
            fileName += ".gif";
        }

        const uploadResult = await submitGifToServer(base, token, bytes, fileName, contentType);
        if (!uploadResult.ok) {
            logger.error("Upload API rejected the downloaded media", {
                status: uploadResult.status,
                error: uploadResult.error,
                fileName,
                bytes: bytes.byteLength,
                contentType
            });
            if (uploadResult.status === 401) {
                await clearStoredUploadToken(base);
                notifyUpload("CatGIFs connection expired or was revoked. Reconnect in plugin settings.", "failure");
            } else {
                notifyUpload(uploadResult.error ?? "CatGIFs could not accept this GIF.", "failure");
            }
            return;
        }
        notifyUpload("GIF submitted to CatGIFs for review.", "success");
    } catch (error) {
        logger.error("GIF upload failed:", error);
        notifyUpload(error instanceof Error ? error.message : "Could not upload this GIF.", "failure");
    } finally {
        activeUploads.delete(resolved);
    }
}

function buildUploadMenuItem(source: string) {
    return (
        <Menu.MenuItem
            id="catgifs-upload-gif"
            key="catgifs-upload-gif"
            label="Upload to CatGIFs"
            icon={CatIcon}
            leadingAccessory={{ type: "icon", icon: CatIcon }}
            action={() => void uploadGif(source)}
        />
    );
}

// Prefer direct CDN media URLs over provider share pages (tenor.com/view/..., giphy.com/gifs/...),
// falling back to share pages only when no direct media URL is present.
function firstUploadableUrl(candidates: readonly unknown[]): string | null {
    let sharePageFallback: string | null = null;
    for (const candidate of candidates) {
        if (typeof candidate !== "string" || !isUploadableMediaUrl(candidate)) continue;
        const resolved = resolveGifSourceUrl(candidate);
        if (!resolved) continue;
        if (!isSharePageUrl(resolved)) return resolved;
        sharePageFallback ??= resolved;
    }
    return sharePageFallback;
}

function extractPickerCandidates(props: unknown): unknown[] {
    if (!isRecord(props)) return [];
    const containers = [props, props.gif, props.item].filter(isRecord);
    const candidates: unknown[] = [];
    for (const container of containers) {
        for (const key of PICKER_URL_KEYS) {
            if (key in container) candidates.push(container[key]);
        }
    }
    return candidates;
}

function resolveAttachmentUrl(attachment: ContextMediaAttachment | undefined): string | null {
    if (!attachment) return null;
    const raw = attachment.url ?? attachment.proxy_url;
    if (typeof raw !== "string") return null;
    if (attachment.content_type?.startsWith("image/") || attachment.content_type?.startsWith("video/")) {
        return resolveGifSourceUrl(raw);
    }
    return isUploadableMediaUrl(raw) ? resolveGifSourceUrl(raw) : null;
}

function extractMessageMediaUrl(props: MessageContextProps | undefined): string | null {
    if (!props) return null;
    if (props.favoriteableType === "emoji" || props.favoriteableType === "sticker") return null;

    if (props.mediaItem) {
        const mediaUrl = typeof props.mediaItem.url === "string"
            ? props.mediaItem.url
            : typeof props.mediaItem.proxyUrl === "string"
                ? props.mediaItem.proxyUrl
                : null;
        if (mediaUrl) {
            const ct = typeof props.mediaItem.contentType === "string" ? props.mediaItem.contentType : "";
            if (ct.startsWith("image/") || ct.startsWith("video/") || isUploadableMediaUrl(mediaUrl)) {
                const resolved = resolveGifSourceUrl(mediaUrl);
                if (resolved && !isSharePageUrl(resolved)) return resolved;
            }
        }
    }

    const directAttachment = resolveAttachmentUrl(props.attachment);
    if (directAttachment) return directAttachment;

    const directItem = firstUploadableUrl(extractPickerCandidates(props));
    if (directItem && !isSharePageUrl(directItem)) return directItem;

    const msg = props.message?.messageSnapshots?.[0]?.message ?? props.message;
    if (msg) {
        if (msg.attachments && msg.attachments.length > 0) {
            const preferred = msg.attachments.find(a =>
                a.content_type?.includes("gif") || /\.gif(?:[?#]|$)/i.test(a.url ?? "") || /\.gif(?:[?#]|$)/i.test(a.proxy_url ?? "")
            );
            if (preferred) {
                const preferredUrl = resolveAttachmentUrl(preferred);
                if (preferredUrl) return preferredUrl;
            }
            for (const attachment of msg.attachments) {
                const url = resolveAttachmentUrl(attachment);
                if (url) return url;
            }
        }

        if (msg.embeds) {
            for (const embed of msg.embeds) {
                const embedUrl = firstUploadableUrl([
                    embed.image?.proxyURL,
                    embed.image?.url,
                    embed.video?.proxyURL,
                    embed.video?.url,
                    embed.thumbnail?.proxyURL,
                    embed.thumbnail?.url,
                    embed.url
                ]);
                if (embedUrl) return embedUrl;
            }
        }

        const textGif = findGifUrlInText(msg.content);
        if (textGif) return textGif;
    }

    return directItem;
}

const gifPickerContextMenu: NavContextMenuPatchCallback = (children, props: unknown) => {
    if (children.some(child => child?.props?.id === "catgifs-upload-gif")) return;
    const source = firstUploadableUrl(extractPickerCandidates(props));
    if (!source) return;
    children.push(buildUploadMenuItem(source));
};

const imageContextMenu: NavContextMenuPatchCallback = (children, props: unknown) => {
    const source = firstUploadableUrl(extractPickerCandidates(props));
    if (!source) return;

    const group = findGroupChildrenByChildId(["open-native-link", "copy-native-link"], children) ?? children;
    if (group.some(child => child?.props?.id === "catgifs-upload-gif")) return;
    group.push(buildUploadMenuItem(source));
};

const messageContextMenu: NavContextMenuPatchCallback = (children, props: MessageContextProps | undefined) => {
    const source = extractMessageMediaUrl(props);
    if (!source) return;

    const group = findGroupChildrenByChildId(["open-native-link", "copy-native-link"], children) ?? children;
    if (group.some(child => child?.props?.id === "catgifs-upload-gif")) return;
    group.push(buildUploadMenuItem(source));
};

function CatGIFsTab({
    Tab,
    activeView
}: {
    Tab: ComponentType<ExpressionPickerTabProps>;
    activeView: string;
}) {
    return (
        <Tab
            id="catgifs-picker-tab"
            aria-controls="catgifs-picker-tab-panel"
            aria-selected={activeView === CATGIFS_VIEW}
            isActive={activeView === CATGIFS_VIEW}
            viewType={CATGIFS_VIEW}
        >
            CatGIFs
        </Tab>
    );
}

const SafeCatGIFsTab = ErrorBoundary.wrap(CatGIFsTab, { noop: true });
const SafeCatGIFsPicker = ErrorBoundary.wrap(CatGIFsPicker, { noop: true });

export default definePlugin({
    name: "CatGIFs",
    description: "Add GIFs from a custom endpoint to the expression picker and upload GIFs from Discord.",
    authors: [{ name: "marni_", id: 282905846457827330n }],
    tags: ["Chat", "Media"],
    enabledByDefault: true,
    reporterTestable: ReporterTestable.Patches,
    settings,
    managedStyle,
    contextMenus: {
        "gif-picker": gifPickerContextMenu,
        "image-context": imageContextMenu,
        "message": messageContextMenu,
        "attachment-link-context": imageContextMenu
    },

    patches: [
        {
            find: "#{intl::EXPRESSION_PICKER_CATEGORIES_A11Y_LABEL}",
            group: true,
            replacement: [
                {
                    match: /(children:\[.{0,300}?,)(?=\i&&\i&&\(0,\i\.jsx\)\((\i),\{id:\i\.\i,"aria-controls":\i\.\i,"aria-selected":(\i)===\i\.\i\.SOUNDBOARD)/,
                    replace: "$1$self.renderCatTab($2,$3),"
                },
                {
                    match: /(\i)===\i\.\i\.GIF&&\i\?\(0,\i\.jsx\)\(\i(?:\.\i)?,\{(?=[^}]{0,150}onSelectGIF:(\i))[^}]{0,150}\}\):null,/,
                    replace: '$&$1==="catgifs"?$self.renderCatGIFsPicker($2):null,'
                }
            ]
        }
    ],

    renderCatTab(Tab: ComponentType<ExpressionPickerTabProps>, activeView: string) {
        return <SafeCatGIFsTab key="catgifs-picker-tab" Tab={Tab} activeView={activeView} />;
    },

    renderCatGIFsPicker(onSelectGIF: (item: { url: string }) => void) {
        return <SafeCatGIFsPicker onSelectGIF={onSelectGIF} />;
    }
});
