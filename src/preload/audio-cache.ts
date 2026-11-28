import { ipcRenderer } from 'electron';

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

const resolveUrl = (payload: {
    cacheKey: string;
    remoteUrl: string;
    serverId: string;
    songId: string;
}): Promise<string> => {
    return ipcRenderer.invoke('audio-cache-resolve-url', payload);
};

const getConfig = (): Promise<AudioCacheConfig> => {
    return ipcRenderer.invoke('audio-cache-get-config');
};

const setConfig = (
    patch: Partial<Pick<AudioCacheConfig, 'cacheDir' | 'enabled' | 'maxSizeMb'>>,
): Promise<AudioCacheConfig> => {
    return ipcRenderer.invoke('audio-cache-set-config', patch);
};

const getStats = (): Promise<AudioCacheStats> => {
    return ipcRenderer.invoke('audio-cache-get-stats');
};

const clear = (): Promise<AudioCacheStats> => {
    return ipcRenderer.invoke('audio-cache-clear');
};

const openFolder = (): Promise<boolean> => {
    return ipcRenderer.invoke('audio-cache-open-folder');
};

const selectFolder = (): Promise<null | string> => {
    return ipcRenderer.invoke('audio-cache-select-folder');
};

export const audioCache = {
    clear,
    getConfig,
    getStats,
    openFolder,
    resolveUrl,
    selectFolder,
    setConfig,
};

export type AudioCache = typeof audioCache;
