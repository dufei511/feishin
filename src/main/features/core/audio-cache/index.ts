import { randomBytes } from 'crypto';
import { app, dialog, ipcMain, shell } from 'electron';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import http, { IncomingMessage, ServerResponse } from 'http';
import https from 'https';
import path from 'path';

import { store } from '../settings';

import log from '/@/main/logger';

export interface AudioCacheConfig {
    cacheDir: string;
    defaultCacheDir: string;
    enabled: boolean;
    maxSizeMb: number;
}

export interface AudioCacheStats {
    fileCount: number;
    totalBytes: number;
}

interface CacheMetadata {
    contentType: string;
    createdAt: number;
    lastAccessedAt: number;
    serverId: string;
    size: number;
    songId: string;
}

interface RegisteredStream {
    remoteUrl: string;
    serverId: string;
    songId: string;
}

const DEFAULT_MAX_SIZE_MB = 2048; // 2 GB
const MAX_REDIRECTS = 5;
const CACHE_KEY_REGEX = /^[a-f0-9]{64}$/;

const sessionToken = randomBytes(16).toString('hex');
const urlRegistry = new Map<string, RegisteredStream>();
const inFlightDownloads = new Map<string, AbortController>();

let proxyServer: http.Server | null = null;
let proxyPort: null | number = null;
let evictInProgress = false;

const getDefaultCacheDir = (): string => {
    return path.join(app.getPath('userData'), 'audio-cache');
};

const getCacheConfig = (): AudioCacheConfig => {
    const defaultCacheDir = getDefaultCacheDir();
    const enabled = store.get('audio_cache_enabled', true) as boolean;
    const rawMaxSize = store.get('audio_cache_max_size_mb', DEFAULT_MAX_SIZE_MB);
    const maxSizeMb =
        typeof rawMaxSize === 'number' && Number.isFinite(rawMaxSize) && rawMaxSize >= 64
            ? rawMaxSize
            : DEFAULT_MAX_SIZE_MB;
    const storedDir = store.get('audio_cache_dir') as string | undefined;
    const cacheDir = storedDir && storedDir.trim().length > 0 ? storedDir : defaultCacheDir;

    return {
        cacheDir,
        defaultCacheDir,
        enabled: Boolean(enabled),
        maxSizeMb,
    };
};

const getAudioFilePath = (cacheDir: string, cacheKey: string): string => {
    return path.join(cacheDir, `${cacheKey}.audio`);
};

const getMetaFilePath = (cacheDir: string, cacheKey: string): string => {
    return path.join(cacheDir, `${cacheKey}.meta.json`);
};

const getPartFilePath = (cacheDir: string, cacheKey: string): string => {
    return path.join(cacheDir, `${cacheKey}.part`);
};

const ensureCacheDir = async (cacheDir: string): Promise<void> => {
    await fs.mkdir(cacheDir, { recursive: true });
};

const readMetadata = async (cacheDir: string, cacheKey: string): Promise<CacheMetadata | null> => {
    try {
        const raw = await fs.readFile(getMetaFilePath(cacheDir, cacheKey), 'utf8');
        return JSON.parse(raw) as CacheMetadata;
    } catch {
        return null;
    }
};

const touchAccessTime = async (cacheDir: string, cacheKey: string): Promise<void> => {
    const now = new Date();
    const audioPath = getAudioFilePath(cacheDir, cacheKey);
    try {
        await fs.utimes(audioPath, now, now);
    } catch {
        // Ignore utimes errors on filesystems that do not support it
    }
};

const getCacheStats = async (): Promise<AudioCacheStats> => {
    const { cacheDir } = getCacheConfig();
    try {
        const entries = await fs.readdir(cacheDir);
        let fileCount = 0;
        let totalBytes = 0;

        for (const entry of entries) {
            if (!entry.endsWith('.audio')) {
                continue;
            }
            try {
                const stat = await fs.stat(path.join(cacheDir, entry));
                if (stat.isFile()) {
                    fileCount += 1;
                    totalBytes += stat.size;
                }
            } catch {
                // Skip vanished files
            }
        }

        return { fileCount, totalBytes };
    } catch {
        return { fileCount: 0, totalBytes: 0 };
    }
};

const cleanupOrphanPartFiles = async (cacheDir: string): Promise<void> => {
    try {
        const entries = await fs.readdir(cacheDir);
        for (const entry of entries) {
            if (entry.endsWith('.part')) {
                await fs.unlink(path.join(cacheDir, entry)).catch(() => {});
            }
        }
    } catch {
        // Directory may not exist yet
    }
};

const evictIfNeeded = async (): Promise<void> => {
    if (evictInProgress) {
        return;
    }

    evictInProgress = true;
    try {
        const { cacheDir, maxSizeMb } = getCacheConfig();
        const maxBytes = maxSizeMb * 1024 * 1024;

        let entries: string[];
        try {
            entries = await fs.readdir(cacheDir);
        } catch {
            return;
        }

        const files: Array<{ atimeMs: number; key: string; size: number }> = [];
        let totalBytes = 0;

        for (const entry of entries) {
            if (!entry.endsWith('.audio')) {
                continue;
            }
            const key = entry.slice(0, -'.audio'.length);
            try {
                const stat = await fs.stat(path.join(cacheDir, entry));
                if (stat.isFile()) {
                    files.push({
                        atimeMs: stat.atimeMs || stat.mtimeMs,
                        key,
                        size: stat.size,
                    });
                    totalBytes += stat.size;
                }
            } catch {
                // Ignore vanished files
            }
        }

        if (totalBytes <= maxBytes) {
            return;
        }

        // Oldest accessed first (LRU)
        files.sort((a, b) => a.atimeMs - b.atimeMs);

        for (const file of files) {
            if (totalBytes <= maxBytes) {
                break;
            }
            await fs.unlink(getAudioFilePath(cacheDir, file.key)).catch(() => {});
            await fs.unlink(getMetaFilePath(cacheDir, file.key)).catch(() => {});
            totalBytes -= file.size;
        }
    } finally {
        evictInProgress = false;
    }
};

const requestUpstream = (
    targetUrl: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    redirectCount = 0,
): Promise<IncomingMessage> => {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Aborted'));
            return;
        }

        let parsed: URL;
        try {
            parsed = new URL(targetUrl);
        } catch (err) {
            reject(err);
            return;
        }

        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? https : http;
        const ignoreSsl = Boolean(store.get('ignore_ssl'));

        const req = client.request(
            parsed,
            {
                headers,
                method: 'GET',
                ...(isHttps ? { rejectUnauthorized: !ignoreSsl } : {}),
            },
            (res) => {
                const status = res.statusCode ?? 0;
                const location = res.headers.location;
                if (
                    [301, 302, 303, 307, 308].includes(status) &&
                    location &&
                    redirectCount < MAX_REDIRECTS
                ) {
                    res.resume();
                    const nextUrl = new URL(location, parsed).toString();
                    requestUpstream(nextUrl, headers, signal, redirectCount + 1)
                        .then(resolve)
                        .catch(reject);
                    return;
                }

                resolve(res);
            },
        );

        const onAbort = () => {
            req.destroy(new Error('Aborted'));
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
            req.on('close', () => {
                signal.removeEventListener('abort', onAbort);
            });
        }

        req.on('error', reject);
        req.end();
    });
};

const cacheInBackground = (cacheKey: string, entry: RegisteredStream): void => {
    const config = getCacheConfig();
    if (!config.enabled) {
        return;
    }

    if (inFlightDownloads.has(cacheKey)) {
        return;
    }

    const controller = new AbortController();
    inFlightDownloads.set(cacheKey, controller);

    const run = async () => {
        const { cacheDir } = getCacheConfig();
        await ensureCacheDir(cacheDir);

        const audioPath = getAudioFilePath(cacheDir, cacheKey);
        const metaPath = getMetaFilePath(cacheDir, cacheKey);
        const partPath = getPartFilePath(cacheDir, cacheKey);

        // Already cached by another race
        try {
            await fs.access(audioPath);
            return;
        } catch {
            // Proceed to download
        }

        const upstreamRes = await requestUpstream(entry.remoteUrl, {}, controller.signal);
        const statusCode = upstreamRes.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
            upstreamRes.resume();
            return;
        }

        const contentType = upstreamRes.headers['content-type'] || 'application/octet-stream';
        const expectedLengthHeader = upstreamRes.headers['content-length'];
        const expectedLength = expectedLengthHeader
            ? Number.parseInt(expectedLengthHeader, 10)
            : NaN;

        let writtenBytes = 0;
        const fileStream = createWriteStream(partPath);

        try {
            await new Promise<void>((resolve, reject) => {
                const cleanupListeners = () => {
                    upstreamRes.removeAllListeners();
                    fileStream.removeAllListeners();
                };

                upstreamRes.on('data', (chunk: Buffer) => {
                    writtenBytes += chunk.length;
                });

                upstreamRes.on('error', (err) => {
                    cleanupListeners();
                    fileStream.destroy();
                    reject(err);
                });

                fileStream.on('error', (err) => {
                    cleanupListeners();
                    upstreamRes.destroy();
                    reject(err);
                });

                fileStream.on('finish', () => {
                    cleanupListeners();
                    resolve();
                });

                upstreamRes.pipe(fileStream);
            });

            if (controller.signal.aborted) {
                await fs.unlink(partPath).catch(() => {});
                return;
            }

            if (
                writtenBytes <= 0 ||
                (Number.isFinite(expectedLength) &&
                    expectedLength > 0 &&
                    writtenBytes !== expectedLength)
            ) {
                await fs.unlink(partPath).catch(() => {});
                return;
            }

            await fs.rename(partPath, audioPath);

            const now = Date.now();
            const metadata: CacheMetadata = {
                contentType,
                createdAt: now,
                lastAccessedAt: now,
                serverId: entry.serverId,
                size: writtenBytes,
                songId: entry.songId,
            };
            await fs.writeFile(metaPath, JSON.stringify(metadata), 'utf8');
            await evictIfNeeded();
        } catch (err) {
            await fs.unlink(partPath).catch(() => {});
            if (!controller.signal.aborted) {
                log.warn('Audio cache background download failed', {
                    cacheKey,
                    error: String(err),
                });
            }
        }
    };

    run()
        .catch((err) => {
            if (!controller.signal.aborted) {
                log.warn('Audio cache download error', { cacheKey, error: String(err) });
            }
        })
        .finally(() => {
            inFlightDownloads.delete(cacheKey);
        });
};

const setCorsHeaders = (res: ServerResponse): void => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    );
};

const serveLocalCachedFile = async (
    req: IncomingMessage,
    res: ServerResponse,
    cacheDir: string,
    cacheKey: string,
): Promise<boolean> => {
    const audioPath = getAudioFilePath(cacheDir, cacheKey);
    let stat;
    try {
        stat = await fs.stat(audioPath);
        if (!stat.isFile() || stat.size <= 0) {
            return false;
        }
    } catch {
        return false;
    }

    const meta = await readMetadata(cacheDir, cacheKey);
    const contentType = meta?.contentType || 'audio/mpeg';
    const totalSize = stat.size;

    void touchAccessTime(cacheDir, cacheKey);

    setCorsHeaders(res);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Feishin-Audio-Cache', 'HIT');

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
        const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
        if (!match) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return true;
        }

        let start = match[1] ? Number.parseInt(match[1], 10) : 0;
        let end = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;

        if (!match[1] && match[2]) {
            // Suffix range: bytes=-N
            const suffixLength = Number.parseInt(match[2], 10);
            start = Math.max(0, totalSize - suffixLength);
            end = totalSize - 1;
        }

        if (
            start >= totalSize ||
            end >= totalSize ||
            start > end ||
            Number.isNaN(start) ||
            Number.isNaN(end)
        ) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return true;
        }

        const chunkSize = end - start + 1;
        res.writeHead(206, {
            'Content-Length': chunkSize,
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        });

        if (req.method === 'HEAD') {
            res.end();
            return true;
        }

        const stream = createReadStream(audioPath, { end, start });
        stream.on('error', () => {
            if (!res.headersSent) {
                res.writeHead(500);
            }
            res.end();
        });
        req.on('close', () => {
            stream.destroy();
        });
        stream.pipe(res);
        return true;
    }

    res.writeHead(200, { 'Content-Length': totalSize });
    if (req.method === 'HEAD') {
        res.end();
        return true;
    }

    const stream = createReadStream(audioPath);
    stream.on('error', () => {
        if (!res.headersSent) {
            res.writeHead(500);
        }
        res.end();
    });
    req.on('close', () => {
        stream.destroy();
    });
    stream.pipe(res);
    return true;
};

const handleProxyRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const parts = reqUrl.pathname.split('/').filter(Boolean);
    // Expected: /stream/:token/:cacheKey
    if (parts.length !== 3 || parts[0] !== 'stream' || parts[1] !== sessionToken) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    const cacheKey = parts[2];
    if (!CACHE_KEY_REGEX.test(cacheKey)) {
        res.writeHead(400);
        res.end('Invalid cache key');
        return;
    }

    const config = getCacheConfig();

    // 1. Try local cache first
    if (config.enabled) {
        const served = await serveLocalCachedFile(req, res, config.cacheDir, cacheKey);
        if (served) {
            return;
        }
    }

    // 2. Cache miss -> stream directly from upstream + trigger deduped background download
    const entry = urlRegistry.get(cacheKey);
    if (!entry) {
        res.writeHead(404);
        res.end('Stream not registered');
        return;
    }

    if (config.enabled) {
        cacheInBackground(cacheKey, entry);
    }

    const forwardHeaders: Record<string, string> = {};
    if (req.headers.range) {
        forwardHeaders.range = req.headers.range;
    }

    const abortController = new AbortController();
    req.on('close', () => {
        if (!res.writableEnded) {
            abortController.abort();
        }
    });

    try {
        const upstreamRes = await requestUpstream(
            entry.remoteUrl,
            forwardHeaders,
            abortController.signal,
        );
        const statusCode = upstreamRes.statusCode ?? 502;
        const responseHeaders: Record<string, string | string[]> = {
            'X-Feishin-Audio-Cache': 'MISS',
        };

        const passthroughHeaderNames = [
            'content-type',
            'content-length',
            'content-range',
            'accept-ranges',
            'etag',
            'last-modified',
        ];

        for (const name of passthroughHeaderNames) {
            const val = upstreamRes.headers[name];
            if (val !== undefined) {
                responseHeaders[name] = val;
            }
        }

        res.writeHead(statusCode, responseHeaders);

        if (req.method === 'HEAD') {
            upstreamRes.resume();
            res.end();
            return;
        }

        upstreamRes.on('error', () => {
            res.end();
        });
        upstreamRes.pipe(res);
    } catch (err) {
        if (!abortController.signal.aborted && !res.headersSent) {
            log.error('Audio cache proxy upstream error', err);
            res.writeHead(502);
            res.end('Upstream error');
        }
    }
};

const startProxyServer = async (): Promise<null | number> => {
    if (proxyServer && proxyPort !== null) {
        return proxyPort;
    }

    const { cacheDir } = getCacheConfig();
    await ensureCacheDir(cacheDir).catch(() => {});
    await cleanupOrphanPartFiles(cacheDir);

    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            handleProxyRequest(req, res).catch((err) => {
                log.error('Audio cache proxy handler error', err);
                if (!res.headersSent) {
                    res.writeHead(500);
                    res.end('Internal error');
                }
            });
        });

        server.on('error', (err) => {
            log.error('Audio cache proxy server failed to start', err);
            resolve(null);
        });

        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (addr && typeof addr === 'object') {
                proxyServer = server;
                proxyPort = addr.port;
                log.info('Audio cache proxy started', { port: proxyPort });
                resolve(proxyPort);
            } else {
                resolve(null);
            }
        });
    });
};

const clearAudioCache = async (): Promise<AudioCacheStats> => {
    for (const controller of inFlightDownloads.values()) {
        controller.abort();
    }
    inFlightDownloads.clear();

    const { cacheDir } = getCacheConfig();
    try {
        const entries = await fs.readdir(cacheDir);
        for (const entry of entries) {
            if (
                entry.endsWith('.audio') ||
                entry.endsWith('.meta.json') ||
                entry.endsWith('.part')
            ) {
                await fs.unlink(path.join(cacheDir, entry)).catch(() => {});
            }
        }
    } catch {
        // Ignore if directory does not exist
    }

    return getCacheStats();
};

const shutdownAudioCache = (): void => {
    for (const controller of inFlightDownloads.values()) {
        controller.abort();
    }
    inFlightDownloads.clear();

    if (proxyServer) {
        proxyServer.close();
        proxyServer = null;
        proxyPort = null;
    }
};

ipcMain.handle(
    'audio-cache-resolve-url',
    async (
        _event,
        payload: {
            cacheKey: string;
            remoteUrl: string;
            serverId: string;
            songId: string;
        },
    ): Promise<string> => {
        const { cacheKey, remoteUrl, serverId, songId } = payload;
        const config = getCacheConfig();
        if (!config.enabled || !CACHE_KEY_REGEX.test(cacheKey)) {
            return remoteUrl;
        }

        const port = await startProxyServer();
        if (!port) {
            return remoteUrl;
        }

        urlRegistry.set(cacheKey, { remoteUrl, serverId, songId });
        return `http://127.0.0.1:${port}/stream/${sessionToken}/${cacheKey}`;
    },
);

ipcMain.handle('audio-cache-get-config', (): AudioCacheConfig => {
    return getCacheConfig();
});

ipcMain.handle(
    'audio-cache-set-config',
    async (
        _event,
        patch: Partial<Pick<AudioCacheConfig, 'cacheDir' | 'enabled' | 'maxSizeMb'>>,
    ): Promise<AudioCacheConfig> => {
        if (typeof patch.enabled === 'boolean') {
            store.set('audio_cache_enabled', patch.enabled);
        }
        if (
            typeof patch.maxSizeMb === 'number' &&
            Number.isFinite(patch.maxSizeMb) &&
            patch.maxSizeMb >= 64
        ) {
            store.set('audio_cache_max_size_mb', Math.round(patch.maxSizeMb));
            await evictIfNeeded();
        }
        if (typeof patch.cacheDir === 'string') {
            const trimmed = patch.cacheDir.trim();
            if (trimmed.length === 0) {
                store.delete('audio_cache_dir');
            } else {
                store.set('audio_cache_dir', trimmed);
                await ensureCacheDir(trimmed).catch(() => {});
            }
        }
        return getCacheConfig();
    },
);

ipcMain.handle('audio-cache-get-stats', async (): Promise<AudioCacheStats> => {
    return getCacheStats();
});

ipcMain.handle('audio-cache-clear', async (): Promise<AudioCacheStats> => {
    return clearAudioCache();
});

ipcMain.handle('audio-cache-open-folder', async (): Promise<boolean> => {
    const { cacheDir } = getCacheConfig();
    await ensureCacheDir(cacheDir);
    await shell.openPath(cacheDir);
    return true;
});

ipcMain.handle('audio-cache-select-folder', async (): Promise<null | string> => {
    const { cacheDir } = getCacheConfig();
    const result = await dialog.showOpenDialog({
        defaultPath: cacheDir,
        properties: ['openDirectory', 'createDirectory'],
    });
    const selected = result.filePaths[0] || null;
    if (selected) {
        store.set('audio_cache_dir', selected);
        await ensureCacheDir(selected).catch(() => {});
    }
    return selected;
});

app.whenReady()
    .then(() => {
        if (getCacheConfig().enabled) {
            return startProxyServer();
        }
        return null;
    })
    .catch((err) => log.error('Failed to initialize audio cache proxy', err));

app.on('before-quit', () => {
    shutdownAudioCache();
});
