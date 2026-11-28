import {
    PersistedClient,
    Persister,
    PersistQueryClientProvider,
} from '@tanstack/react-query-persist-client';
import { del, get, set } from 'idb-keyval';
import { createRoot } from 'react-dom/client';

import { App } from '/@/renderer/app';
import { queryClient } from '/@/renderer/lib/react-query';

function createIDBPersister(idbValidKey: IDBValidKey = 'reactQuery') {
    return {
        persistClient: async (client: PersistedClient) => {
            set(idbValidKey, client);
        },
        removeClient: async () => {
            await del(idbValidKey);
        },
        restoreClient: async () => {
            return await get<PersistedClient>(idbValidKey);
        },
    } as Persister;
}

const indexedDbPersister = createIDBPersister('feishin');

const PERSISTED_QUERY_DOMAINS = new Set([
    'albumArtists',
    'albums',
    'artists',
    'folders',
    'genres',
    'musicFolders',
    'playlists',
    'songs',
]);

createRoot(document.getElementById('root')!).render(
    <PersistQueryClientProvider
        client={queryClient}
        persistOptions={{
            buster: 'feishin',
            dehydrateOptions: {
                shouldDehydrateQuery: (query) => {
                    const isSuccess = query.state.status === 'success';
                    if (!isSuccess) {
                        return false;
                    }

                    const isLyricsQueryKey =
                        query.queryKey.includes('song') &&
                        query.queryKey.includes('lyrics') &&
                        query.queryKey.includes('select');

                    if (isLyricsQueryKey) {
                        return true;
                    }

                    const domain = query.queryKey[1];
                    return typeof domain === 'string' && PERSISTED_QUERY_DOMAINS.has(domain);
                },
            },
            hydrateOptions: {
                defaultOptions: {
                    queries: {
                        gcTime: 1000 * 60 * 60 * 24 * 7,
                    },
                },
            },
            maxAge: 1000 * 60 * 60 * 24 * 30,
            persister: indexedDbPersister,
        }}
    >
        <App />
    </PersistQueryClientProvider>,
);
