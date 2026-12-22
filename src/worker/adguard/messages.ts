export const EXTENSION_HANDLER_NAME = 'app' as const;

export const EXTENSION_MESSAGE_TYPES = {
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
} as const;

export type ExtensionMessageType =
  (typeof EXTENSION_MESSAGE_TYPES)[keyof typeof EXTENSION_MESSAGE_TYPES];

export interface ExtensionMessage<T = unknown> {
  handlerName: 'app';
  type: ExtensionMessageType;
  data?: T;
}

export type SettingValue = boolean | number | string;

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface ChangeUserSettingData {
  key: string;
  value: SettingValue;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface ChangeApplicationFilteringPausedData {
  state: boolean;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface EnableFiltersGroupData {
  groupId: number;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface DisableFiltersGroupData {
  groupId: number;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface DisableFilterData {
  filterId: number;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface SubscribeToCustomFilterData {
  filter: {
    customUrl: string;
    name: string;
    trusted: boolean;
  };
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface RemoveAntiBannerFilterData {
  filterId: number;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface SaveUserRulesData {
  value: string;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface SaveAllowlistDomainsData {
  value: string;
}

export interface ExtensionCustomFilterMetadata {
  filterId: number;
  displayNumber: number;
  groupId: number;
  name: string;
  description: string;
  homepage: string;
  version: string;
  checksum: string | null;
  tags: number[];
  customUrl: string;
  trusted: boolean;
  expires: number;
  timeUpdated: number;
}

export interface ExtensionFilterEntry {
  filterId: number;
  name: string;
  groupId: number;
  enabled: boolean;
  installed: boolean;
  loaded: boolean;
  disabledAsUnused: boolean;
  languages: string[];
  customUrl?: string;
  trusted?: boolean;
  displayNumber?: number;
  description?: string;
  homepage?: string;
  version?: string;
  checksum?: string | null;
  tags?: number[];
  expires?: number;
  timeUpdated?: number;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface ExtensionGroupEntry {
  groupId: number;
  groupName: string;
  groupDescription: string;
  displayNumber: number;
  enabled: boolean;
  touched: boolean;
  filters: ExtensionFilterEntry[];
}

export interface ExtensionOptionsData {
  appVersion?: string;
  settings?: {
    values?: Record<string, SettingValue>;
    names?: Record<string, string>;
    defaultValues?: Record<string, SettingValue>;
  };
  filtersInfo?: {
    rulesCount?: number;
  };
  filtersMetadata?: {
    filters?: ExtensionFilterEntry[];
    categories?: ExtensionGroupEntry[];
  };
}

export interface ExtensionUserRulesResponse {
  content?: string;
  appVersion?: string;
}

export interface ExtensionAllowlistResponse {
  content?: string;
  appVersion?: string;
}
