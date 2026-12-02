/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const MAX_DIMENSION = 360;
const TARGET_FPS = 10;
const MAX_FRAMES = 80;
const MAX_DURATION_SEC = 8;

// Build a 256-color RGB palette (6x7x6 = 252 colors + 4 grays) for fast zero-dependency GIF89a encoding.
function buildPalette(): Uint8Array {
    const palette = new Uint8Array(256 * 3);
    let idx = 0;
    for (let r = 0; r < 6; r++) {
        for (let g = 0; g < 7; g++) {
            for (let b = 0; b < 6; b++) {
                palette[idx * 3] = Math.round((r * 255) / 5);
                palette[idx * 3 + 1] = Math.round((g * 255) / 6);
                palette[idx * 3 + 2] = Math.round((b * 255) / 5);
                idx++;
            }
        }
    }
    while (idx < 256) {
        const v = Math.round(((idx - 252) * 255) / 3);
        palette[idx * 3] = v;
        palette[idx * 3 + 1] = v;
        palette[idx * 3 + 2] = v;
        idx++;
    }
    return palette;
}

function quantizeFrame(rgba: Uint8ClampedArray, pixelCount: number): Uint8Array {
    const indexed = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
        const r = Math.round((rgba[i * 4] * 5) / 255);
        const g = Math.round((rgba[i * 4 + 1] * 6) / 255);
        const b = Math.round((rgba[i * 4 + 2] * 5) / 255);
        indexed[i] = r * 42 + g * 6 + b;
    }
    return indexed;
}

function lzwEncode(indices: Uint8Array, table: Int32Array): Uint8Array {
    const minCodeSize = 8;
    const clearCode = 256;
    const endCode = 257;
    const out: number[] = [minCodeSize];
    const subBlock: number[] = [];

    let bitBuf = 0;
    let bitCount = 0;
    const flushSubBlock = () => {
        if (subBlock.length > 0) {
            out.push(subBlock.length, ...subBlock);
            subBlock.length = 0;
        }
    };
    const emitCode = (code: number, size: number) => {
        bitBuf |= code << bitCount;
        bitCount += size;
        while (bitCount >= 8) {
            subBlock.push(bitBuf & 0xFF);
            if (subBlock.length === 255) flushSubBlock();
            bitBuf >>= 8;
            bitCount -= 8;
        }
    };

    table.fill(-1);
    let nextCode = 258;
    let codeSize = 9;

    emitCode(clearCode, codeSize);
    if (indices.length === 0) {
        emitCode(endCode, codeSize);
    } else {
        let prefix = indices[0];
        for (let i = 1; i < indices.length; i++) {
            const k = indices[i];
            const key = (prefix << 8) | k;
            const hit = table[key];
            if (hit !== -1) {
                prefix = hit;
            } else {
                emitCode(prefix, codeSize);
                if (nextCode < 4096) {
                    table[key] = nextCode++;
                    if (nextCode > (1 << codeSize) && codeSize < 12) {
                        codeSize++;
                    }
                } else {
                    emitCode(clearCode, codeSize);
                    table.fill(-1);
                    nextCode = 258;
                    codeSize = 9;
                }
                prefix = k;
            }
        }
        emitCode(prefix, codeSize);
        emitCode(endCode, codeSize);
    }

    if (bitCount > 0) {
        subBlock.push(bitBuf & 0xFF);
    }
    flushSubBlock();
    out.push(0);
    return new Uint8Array(out);
}

export async function convertVideoBytesToGif(videoBytes: Uint8Array, mimeType: string): Promise<Uint8Array> {
    const blobUrl = URL.createObjectURL(new Blob([new Uint8Array(videoBytes)], { type: mimeType }));
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = blobUrl;

    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Timed out decoding video media.")), 10_000);
            video.onloadedmetadata = () => {
                clearTimeout(timer);
                resolve();
            };
            video.onerror = () => {
                clearTimeout(timer);
                reject(new Error("Could not decode video media."));
            };
        });

        const rawW = video.videoWidth || 320;
        const rawH = video.videoHeight || 240;
        const scale = Math.min(1, MAX_DIMENSION / Math.max(rawW, rawH));
        const width = Math.max(2, Math.round(rawW * scale));
        const height = Math.max(2, Math.round(rawH * scale));
        const duration = Number.isFinite(video.duration) && video.duration > 0
            ? Math.min(video.duration, MAX_DURATION_SEC)
            : 3;
        const frameCount = Math.max(1, Math.min(MAX_FRAMES, Math.round(duration * TARGET_FPS)));
        const stepSec = duration / frameCount;
        const delayCs = Math.max(2, Math.round(stepSec * 100));

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("Canvas context unavailable.");

        const palette = buildPalette();
        const chunks: Uint8Array[] = [];

        const header = new Uint8Array(13 + palette.length + 19);
        header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
        header[6] = width & 0xFF;
        header[7] = (width >> 8) & 0xFF;
        header[8] = height & 0xFF;
        header[9] = (height >> 8) & 0xFF;
        header[10] = 0xF7;
        header[11] = 0;
        header[12] = 0;
        header.set(palette, 13);
        header.set(
            [
                0x21, 0xFF, 0x0B,
                0x4E, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2E, 0x30,
                0x03, 0x01, 0x00, 0x00, 0x00
            ],
            13 + palette.length
        );
        chunks.push(header);

        const lzwTable = new Int32Array(4096 * 256);

        for (let i = 0; i < frameCount; i++) {
            video.currentTime = Math.min(duration - 0.001, i * stepSec);
            await new Promise<void>(resolve => {
                const done = () => {
                    video.onseeked = null;
                    resolve();
                };
                video.onseeked = done;
                setTimeout(done, 400);
            });

            ctx.drawImage(video, 0, 0, width, height);
            const { data } = ctx.getImageData(0, 0, width, height);
            const indexed = quantizeFrame(data, width * height);
            const encoded = lzwEncode(indexed, lzwTable);

            const frameHeader = new Uint8Array(18);
            frameHeader.set([0x21, 0xF9, 0x04, 0x00, delayCs & 0xFF, (delayCs >> 8) & 0xFF, 0x00, 0x00], 0);
            frameHeader[8] = 0x2C;
            frameHeader[13] = width & 0xFF;
            frameHeader[14] = (width >> 8) & 0xFF;
            frameHeader[15] = height & 0xFF;
            frameHeader[16] = (height >> 8) & 0xFF;
            frameHeader[17] = 0x00;

            chunks.push(frameHeader, encoded);
        }

        chunks.push(new Uint8Array([0x3B]));

        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const result = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return result;
    } finally {
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(blobUrl);
    }
}
