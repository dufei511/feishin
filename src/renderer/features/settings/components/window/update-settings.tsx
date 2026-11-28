import isElectron from 'is-electron';
import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import packageJson from '../../../../../../package.json';

import {
    SettingOption,
    SettingsSection,
} from '/@/renderer/features/settings/components/settings-section';
import {
    useAppStore,
    useLatestVersion,
    useSettingsStoreActions,
    useWindowSettings,
} from '/@/renderer/store';
import { SHOW_UPDATE_DIALOG_EVENT } from '/@/renderer/update-available-dialog';
import { Button } from '/@/shared/components/button/button';
import { Group } from '/@/shared/components/group/group';
import { Switch } from '/@/shared/components/switch/switch';
import { toast } from '/@/shared/components/toast/toast';

const localSettings = isElectron() ? window.api.localSettings : null;
const utils = isElectron() ? window.api.utils : null;

export const UpdateSettings = memo(() => {
    const { t } = useTranslation();
    const settings = useWindowSettings();
    const { setSettings } = useSettingsStoreActions();
    const { isUpdateAvailable, latestVersion } = useLatestVersion();
    const setLatestVersion = useAppStore((state) => state.actions.setLatestVersion);
    const [isChecking, setIsChecking] = useState(false);

    const handleCheckForUpdates = async () => {
        if (!utils?.checkForUpdates) return;
        setIsChecking(true);
        try {
            const result = await utils.checkForUpdates();
            if (result.error) {
                toast.error({
                    message: t('setting.checkUpdatesFailed', {
                        defaultValue: '检查更新失败: {{error}}',
                        error: result.error,
                    }),
                });
                return;
            }

            if (result.latestVersion) {
                setLatestVersion(result.latestVersion);
            }

            if (result.updateAvailable && result.latestVersion) {
                toast.info({
                    message: t('setting.newUpstreamVersionFound', {
                        defaultValue: '发现上游新版本 v{{version}}，请手动同步代码并重新构建',
                        version: result.latestVersion,
                    }),
                });
                window.dispatchEvent(
                    new CustomEvent(SHOW_UPDATE_DIALOG_EVENT, {
                        detail: {
                            htmlUrl: result.htmlUrl,
                            version: result.latestVersion,
                        },
                    }),
                );
            } else {
                toast.success({
                    message: t('setting.alreadyLatestVersion', {
                        defaultValue: '当前已是最新上游版本 (v{{version}})',
                        version: result.currentVersion || packageJson.version,
                    }),
                });
            }
        } catch (error) {
            toast.error({
                message: (error as Error).message,
            });
        } finally {
            setIsChecking(false);
        }
    };

    const versionSummary =
        isUpdateAvailable && latestVersion
            ? t('setting.versionStatusOutdated', {
                  current: packageJson.version,
                  defaultValue:
                      '当前版本 v{{current}} · 上游最新 v{{latest}}（自动覆盖更新已禁用）',
                  latest: latestVersion,
              })
            : t('setting.versionStatusCurrent', {
                  current: packageJson.version,
                  defaultValue:
                      '当前版本 v{{current}}（自定义构建，自动覆盖更新已禁用，仅提示上游新版本）',
              });

    const updateOptions: SettingOption[] = [
        {
            control: (
                <Group gap="xs">
                    <Button
                        disabled={!utils?.checkForUpdates || isChecking}
                        loading={isChecking}
                        onClick={handleCheckForUpdates}
                        size="compact-md"
                        variant="filled"
                    >
                        {t('setting.checkForUpdates', { defaultValue: '检查最新版本' })}
                    </Button>
                </Group>
            ),
            description: versionSummary,
            isHidden: !isElectron(),
            title: t('setting.checkForUpdatesTitle', { defaultValue: '上游版本检查' }),
        },
        {
            control: (
                <Switch
                    aria-label={t('setting.startupUpdateCheck', {
                        defaultValue: '启动时检查上游新版本',
                    })}
                    defaultChecked={!settings.disableAutoUpdate}
                    disabled={!isElectron()}
                    onChange={(e) => {
                        if (!e) return;
                        const enabled = e.currentTarget.checked;
                        localSettings?.set('disable_auto_updates', !enabled);
                        setSettings({
                            window: {
                                disableAutoUpdate: !enabled,
                            },
                        });
                    }}
                />
            ),
            description: t('setting.startupUpdateCheckDescription', {
                defaultValue:
                    '启动软件时自动检查 jeffvli/feishin 是否有新版本，仅弹窗提示，不会自动下载覆盖当前自定义版本。',
            }),
            isHidden: !isElectron(),
            title: t('setting.startupUpdateCheck', { defaultValue: '启动时提示新版本' }),
        },
    ];

    return <SettingsSection options={updateOptions} title={t('page.setting.updates')} />;
});
