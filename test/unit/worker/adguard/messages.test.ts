import { describe, expect, it } from 'vitest';
import {
  EXTENSION_HANDLER_NAME,
  EXTENSION_MESSAGE_TYPES,
  type ChangeApplicationFilteringPausedData,
  type ChangeUserSettingData,
  type DisableFilterData,
  type DisableFiltersGroupData,
  type EnableFiltersGroupData,
  type ExtensionAllowlistResponse,
  type ExtensionCustomFilterMetadata,
  type ExtensionMessage,
  type ExtensionOptionsData,
  type ExtensionUserRulesResponse,
  type RemoveAntiBannerFilterData,
  type SaveAllowlistDomainsData,
  type SaveUserRulesData,
  type SubscribeToCustomFilterData,
} from '../../../../src/worker/adguard/messages.js';
import { makeCustomFilterMetadata, makeFilterEntry, makeGroupEntry } from './fixtures.js';

describe('AdGuard extension messages', () => {
  it('EXTENSION_MESSAGE_TYPES matches the pinned extension v5.6.3 message names', () => {
    expect(EXTENSION_HANDLER_NAME).toBe('app');
    expect(EXTENSION_MESSAGE_TYPES).toEqual({
      getOptionsData: 'getOptionsData',
      getIsAppInitialized: 'getIsAppInitialized',
      getUserRules: 'getUserRules',
      getAllowlistDomains: 'getAllowlistDomains',
      changeUserSetting: 'changeUserSetting',
      changeApplicationFilteringPaused: 'changeApplicationFilteringPaused',
      resetSettings: 'resetSettings',
      enableFiltersGroup: 'enableFiltersGroup',
      disableFiltersGroup: 'disableFiltersGroup',
      addAndEnableFilter: 'addAndEnableFilter',
      disableFilter: 'disableFilter',
      subscribeToCustomFilter: 'subscribeToCustomFilter',
      removeAntiBannerFilter: 'removeAntiBannerFilter',
      saveUserRules: 'saveUserRules',
      saveAllowlistDomains: 'saveAllowlistDomains',
    });
    expect(Object.keys(EXTENSION_MESSAGE_TYPES)).toHaveLength(15);
  });

  it('ExtensionOptionsData, filter, group, custom-filter, and message payload types match the exact v5.6.3 fields', () => {
    const custom = makeFilterEntry({
      filterId: 1000,
      name: 'Custom',
      groupId: 7,
      customUrl: 'https://example.com/custom.txt',
      trusted: true,
      languages: ['en', 'ru'],
    });
    const builtin = makeFilterEntry();
    const group = makeGroupEntry({ filters: [builtin, custom] });
    const customMetadata: ExtensionCustomFilterMetadata = makeCustomFilterMetadata();
    const optionsData: ExtensionOptionsData = {
      appVersion: '5.6.3',
      settings: {
        values: { 'adguard-disabled': false, 'stealth-block-webrtc': true },
        names: { 'adguard-disabled': 'Protection' },
        defaultValues: { 'adguard-disabled': false },
      },
      filtersInfo: { rulesCount: 10 },
      filtersMetadata: { filters: [builtin, custom], categories: [group] },
    };
    const userRules: ExtensionUserRulesResponse = { content: 'rule', appVersion: '5.6.3' };
    const allowlist: ExtensionAllowlistResponse = { content: 'example.com', appVersion: '5.6.3' };
    const changeSetting: ChangeUserSettingData = { key: 'hide-rate-block', value: true };
    const pause: ChangeApplicationFilteringPausedData = { state: false };
    const enableGroup: EnableFiltersGroupData = { groupId: 1 };
    const disableGroup: DisableFiltersGroupData = { groupId: 1 };
    const enableFilter: { filterId: number } = { filterId: 2 };
    const disableFilter: DisableFilterData = { filterId: 2 };
    const subscribe: SubscribeToCustomFilterData = {
      filter: { customUrl: 'https://example.com/custom.txt', name: '', trusted: false },
    };
    const removeFilter: RemoveAntiBannerFilterData = { filterId: 1000 };
    const saveRules: SaveUserRulesData = { value: 'rule' };
    const saveAllowlist: SaveAllowlistDomainsData = { value: 'example.com' };
    const message: ExtensionMessage = {
      handlerName: 'app',
      type: EXTENSION_MESSAGE_TYPES.changeUserSetting,
      data: changeSetting,
    };
    const payloads = [
      changeSetting,
      pause,
      enableGroup,
      disableGroup,
      enableFilter,
      disableFilter,
      subscribe,
      removeFilter,
      saveRules,
      saveAllowlist,
      message,
    ];
    expect(payloads).toHaveLength(11);
    expect(custom).toMatchObject({
      filterId: 1000,
      name: 'Custom',
      groupId: 7,
      enabled: true,
      installed: true,
      loaded: true,
      disabledAsUnused: false,
      languages: ['en', 'ru'],
      customUrl: 'https://example.com/custom.txt',
      trusted: true,
      displayNumber: 0,
      description: '',
      homepage: '',
      version: '',
      checksum: null,
      tags: [],
      expires: 0,
      timeUpdated: 0,
    });
    expect(group).toMatchObject({
      groupId: 1,
      groupName: 'Group 1',
      groupDescription: '',
      displayNumber: 0,
      enabled: true,
      touched: false,
    });
    expect(group.filters).toHaveLength(2);
    expect(optionsData.settings?.names).toEqual({ 'adguard-disabled': 'Protection' });
    expect(optionsData.settings?.defaultValues).toEqual({ 'adguard-disabled': false });
    expect(optionsData.filtersInfo?.rulesCount).toBe(10);
    expect(customMetadata).toMatchObject({
      filterId: 1000,
      displayNumber: 0,
      groupId: 7,
      name: 'Custom Filter',
      description: '',
      homepage: '',
      version: '1.0',
      checksum: null,
      tags: [0],
      customUrl: 'https://example.com/filter.txt',
      trusted: false,
      expires: 0,
      timeUpdated: 0,
    });
    expect(userRules.appVersion).toBe('5.6.3');
    expect(allowlist).toEqual({ content: 'example.com', appVersion: '5.6.3' });
    expect(payloads.every((payload) => typeof payload === 'object')).toBe(true);
  });
});
