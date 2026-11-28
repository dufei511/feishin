import { closeAllModals, openModal } from '@mantine/modals';
import { useQueryClient } from '@tanstack/react-query';
import { del } from 'idb-keyval';
import isElectron from 'is-electron';
import { memo, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
    SettingOption,
    SettingsSection,
} from '/@/renderer/features/settings/components/settings-section';
import { Button } from '/@/shared/components/button/button';
import { Divider } from '/@/shared/components/divider/divider';
import { Group } from '/@/shared/components/group/group';
import { ConfirmModal } from '/@/shared/components/modal/modal';
import { Select } from '/@/shared/components/select/select';
import { Stack } from '/@/shared/components/stack/stack';
import { Switch } from '/@/shared/components/switch/switch';
import { toast } from '/@/shared/components/toast/toast';

const browser = isElectron() ? window.api.browser : null;
const audioCache = isElectron() ? window.api.audioCache : null;

const MAX_CACHE_SIZE_OPTIONS = [
    { label: '512 MB', value: '512' },
    { label: '1 GB', value: '1024' },
    { label: '2 GB', value: '2048' },
    { label: '5 GB', value: '5120' },
    { label: '10 GB', value: '10240' },
    { label: '20 GB', value: '20480' },
    { label: '50 GB', value: '51200' },
];

function formatBytes(bytes: number): string {
    if (bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

export const CacheSettings = memo(() => {
    const [isClearing, setIsClearing] = useState(false);
    const [isClearingAudio, setIsClearingAudio] = useState(false);
    const [audioCacheEnabled, setAudioCacheEnabled] = useState(true);
    const [audioCacheMaxSizeMb, setAudioCacheMaxSizeMb] = useState('2048');
    const [audioCacheDir, setAudioCacheDir] = useState('');
    const [audioCacheStats, setAudioCacheStats] = useState<{
        fileCount: number;
        totalBytes: number;
    }>({ fileCount: 0, totalBytes: 0 });
    const queryClient = useQueryClient();
    const { t } = useTranslation();

    const refreshAudioCacheInfo = useCallback(async () => {
        if (!audioCache) return;
        try {
            const [config, stats] = await Promise.all([
                audioCache.getConfig(),
                audioCache.getStats(),
            ]);
            setAudioCacheEnabled(config.enabled);
            setAudioCacheMaxSizeMb(String(config.maxSizeMb));
            setAudioCacheDir(config.cacheDir);
            setAudioCacheStats(stats);
        } catch (error) {
            console.error('Failed to load audio cache info', error);
        }
    }, []);

    useEffect(() => {
        void refreshAudioCacheInfo();
    }, [refreshAudioCacheInfo]);

    const clearCache = useCallback(
        async (full: boolean) => {
            setIsClearing(true);

            try {
                queryClient.clear();
                await del('feishin');

                if (full && browser) {
                    await browser.clearCache();
                }

                toast.success({
                    message: t('setting.clearCacheSuccess'),
                });
            } catch (error) {
                console.error(error);
                toast.error({ message: (error as Error).message });
            }

            setIsClearing(false);
            closeAllModals();
        },
        [queryClient, t],
    );

    const clearAudioCache = useCallback(async () => {
        if (!audioCache) return;
        setIsClearingAudio(true);
        try {
            const stats = await audioCache.clear();
            setAudioCacheStats(stats);
            toast.success({
                message: t('setting.clearAudioCacheSuccess', {
                    defaultValue: '已清空本地音频缓存',
                }),
            });
        } catch (error) {
            console.error(error);
            toast.error({ message: (error as Error).message });
        } finally {
            setIsClearingAudio(false);
            closeAllModals();
        }
    }, [t]);

    const openResetConfirmModal = (full: boolean) => {
        const key = full ? 'clearCache' : 'clearQueryCache';
        openModal({
            children: (
                <ConfirmModal onConfirm={() => clearCache(full)}>
                    {t(`common.areYouSure`)}
                </ConfirmModal>
            ),
            title: t(`setting.${key}`),
        });
    };

    const openClearAudioCacheModal = () => {
        openModal({
            children: (
                <ConfirmModal onConfirm={clearAudioCache}>{t(`common.areYouSure`)}</ConfirmModal>
            ),
            title: t('setting.clearAudioCache', { defaultValue: '清空本地音频缓存' }),
        });
    };

    const handleSelectAudioCacheFolder = async () => {
        if (!audioCache) return;
        const selected = await audioCache.selectFolder();
        if (selected) {
            setAudioCacheDir(selected);
            await refreshAudioCacheInfo();
        }
    };

    const handleOpenAudioCacheFolder = async () => {
        if (!audioCache) return;
        await audioCache.openFolder();
    };

    const audioCacheOptions: SettingOption[] = audioCache
        ? [
              {
                  control: (
                      <Switch
                          aria-label={t('setting.audioCacheEnabled', {
                              defaultValue: '启用本地音频缓存',
                          })}
                          checked={audioCacheEnabled}
                          onChange={async (e) => {
                              const enabled = e.currentTarget.checked;
                              setAudioCacheEnabled(enabled);
                              await audioCache.setConfig({ enabled });
                          }}
                      />
                  ),
                  description: t('setting.audioCacheEnabledDescription', {
                      defaultValue:
                          '自动将播放过的歌曲缓存到本地磁盘，再次播放时直接读取本地文件，节省流量并提升切歌速度。',
                  }),
                  title: t('setting.audioCacheEnabled', { defaultValue: '启用本地音频缓存' }),
              },
              {
                  control: (
                      <Select
                          data={MAX_CACHE_SIZE_OPTIONS}
                          disabled={!audioCacheEnabled}
                          onChange={async (value) => {
                              if (!value) return;
                              setAudioCacheMaxSizeMb(value);
                              await audioCache.setConfig({ maxSizeMb: Number(value) });
                              await refreshAudioCacheInfo();
                          }}
                          value={audioCacheMaxSizeMb}
                      />
                  ),
                  description: t('setting.audioCacheMaxSizeDescription', {
                      defaultValue: '超出上限时按最近最少使用（LRU）自动清理旧缓存。',
                  }),
                  title: t('setting.audioCacheMaxSize', { defaultValue: '最大缓存容量' }),
              },
              {
                  control: (
                      <Group gap="xs">
                          <Button
                              onClick={handleSelectAudioCacheFolder}
                              size="compact-md"
                              variant="default"
                          >
                              {t('setting.changeFolder', { defaultValue: '更改目录' })}
                          </Button>
                          <Button
                              onClick={handleOpenAudioCacheFolder}
                              size="compact-md"
                              variant="default"
                          >
                              {t('setting.openFolder', { defaultValue: '打开目录' })}
                          </Button>
                      </Group>
                  ),
                  description: audioCacheDir || '-',
                  title: t('setting.audioCacheDirectory', { defaultValue: '缓存目录' }),
              },
              {
                  control: (
                      <Group gap="xs">
                          <Button
                              onClick={() => void refreshAudioCacheInfo()}
                              size="compact-md"
                              variant="default"
                          >
                              {t('action.refresh', { defaultValue: '刷新' })}
                          </Button>
                          <Button
                              disabled={isClearingAudio || audioCacheStats.fileCount === 0}
                              onClick={openClearAudioCacheModal}
                              size="compact-md"
                              variant="filled"
                          >
                              {t('common.clear')}
                          </Button>
                      </Group>
                  ),
                  description: t('setting.audioCacheUsageDescription', {
                      count: audioCacheStats.fileCount,
                      defaultValue: '当前已缓存 {{count}} 首歌曲，占用 {{size}}',
                      size: formatBytes(audioCacheStats.totalBytes),
                  }),
                  title: t('setting.clearAudioCache', { defaultValue: '清空本地音频缓存' }),
              },
          ]
        : [];

    const options: SettingOption[] = [
        {
            control: (
                <Button
                    disabled={isClearing}
                    onClick={() => openResetConfirmModal(false)}
                    size="compact-md"
                    variant="filled"
                >
                    {t('common.clear')}
                </Button>
            ),
            description: t('setting.clearQueryCache', {
                context: 'description',
            }),
            title: t('setting.clearQueryCache'),
        },
        {
            control: (
                <Button
                    disabled={isClearing}
                    onClick={() => openResetConfirmModal(true)}
                    size="compact-md"
                    variant="filled"
                >
                    {t('common.clear')}
                </Button>
            ),
            description: t('setting.clearCache', {
                context: 'description',
            }),
            isHidden: !browser,
            title: t('setting.clearCache'),
        },
    ];

    const handleOpenApplicationDirectory = async () => {
        if (isElectron() && window.api?.utils) {
            await window.api.utils.openApplicationDirectory();
        }
    };

    return (
        <Stack gap="md">
            {audioCache && (
                <>
                    <SettingsSection
                        options={audioCacheOptions}
                        title={t('setting.audioCacheTitle', { defaultValue: '本地音频缓存' })}
                    />
                    <Divider />
                </>
            )}
            <SettingsSection options={options} title={t('page.setting.cache')} />
            {isElectron() && (
                <Group>
                    <Button onClick={handleOpenApplicationDirectory} variant="default">
                        {t('action.openApplicationDirectory')}
                    </Button>
                </Group>
            )}
        </Stack>
    );
});
