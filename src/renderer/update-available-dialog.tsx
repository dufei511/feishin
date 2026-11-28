import isElectron from 'is-electron';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import packageJson from '../../package.json';

import { Button } from '/@/shared/components/button/button';
import { Dialog } from '/@/shared/components/dialog/dialog';
import { Group } from '/@/shared/components/group/group';
import { Icon } from '/@/shared/components/icon/icon';
import { Stack } from '/@/shared/components/stack/stack';
import { Text } from '/@/shared/components/text/text';
import { useLocalStorage } from '/@/shared/hooks/use-local-storage';

export const SHOW_UPDATE_DIALOG_EVENT = 'feishin:show-update-dialog';

export const UpdateAvailableDialog = () => {
    const [opened, setOpened] = useState(false);
    const [version, setVersion] = useState<string>('');
    const [releaseUrl, setReleaseUrl] = useState<string>(
        'https://github.com/dufei511/feishin/releases/latest',
    );
    const { t } = useTranslation();
    const [versionDismissed, setVersionDismissed] = useLocalStorage<string>({
        key: 'version_dismissed',
    });

    useEffect(() => {
        if (!isElectron()) return;

        const handleUpdateAvailable = (newVersion: string) => {
            if (versionDismissed !== newVersion) {
                setVersion(newVersion);
                setReleaseUrl('https://github.com/dufei511/feishin/releases/latest');
                setOpened(true);
            }
        };

        const handleManualShow = (event: Event) => {
            const detail = (event as CustomEvent<{ htmlUrl?: string; version: string }>).detail;
            if (!detail?.version) return;
            setVersion(detail.version);
            setReleaseUrl(detail.htmlUrl || 'https://github.com/dufei511/feishin/releases/latest');
            setOpened(true);
        };

        window.api.utils.rendererUpdateAvailable(handleUpdateAvailable);
        window.addEventListener(SHOW_UPDATE_DIALOG_EVENT, handleManualShow);

        return () => {
            window.api.ipc.removeListener?.('update-available', handleUpdateAvailable);
            window.removeEventListener(SHOW_UPDATE_DIALOG_EVENT, handleManualShow);
        };
    }, [versionDismissed]);

    if (!opened) return null;

    const handleDismiss = () => {
        if (version) {
            setVersionDismissed(version);
        }
        setOpened(false);
    };

    return (
        <Dialog
            onClose={handleDismiss}
            opened={opened}
            position={{ bottom: 100, right: 12 }}
            radius="md"
            size="lg"
            withCloseButton
        >
            <Stack gap="sm">
                <Text fw={700} size="md">
                    {t('common.newVersionAvailable')} - v{version}
                </Text>
                <Text isMuted size="sm">
                    {t('setting.upstreamUpdateNotice', {
                        currentVersion: packageJson.version,
                        defaultValue:
                            '当前版本: v{{currentVersion}}。后台正在从 dufei511/feishin 下载更新（退出应用后自动安装），也可点击查看发布页。',
                    })}
                </Text>
                <Group justify="flex-end">
                    <Button onClick={handleDismiss} size="xs" variant="default">
                        {t('common.dismiss')}
                    </Button>
                    <Button
                        component="a"
                        href={releaseUrl}
                        onClick={handleDismiss}
                        rightSection={<Icon icon="externalLink" size="sm" />}
                        size="xs"
                        target="_blank"
                        variant="filled"
                    >
                        {t('action.viewMore')}
                    </Button>
                </Group>
            </Stack>
        </Dialog>
    );
};
