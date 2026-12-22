import type {
  ExtensionCustomFilterMetadata,
  ExtensionFilterEntry,
  ExtensionGroupEntry,
  ExtensionMessageType,
} from '../../../../src/worker/adguard/messages.js';
import type {
  ExtensionBridge,
  ExtensionOperationPage,
} from '../../../../src/worker/adguard/bridge.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../../src/worker/adguard/messages.js';
import { vi } from 'vitest';

export function makeFilterEntry(
  overrides: Partial<ExtensionFilterEntry> = {},
): ExtensionFilterEntry {
  return {
    filterId: 1,
    name: 'Filter 1',
    groupId: 1,
    enabled: true,
    installed: true,
    loaded: true,
    disabledAsUnused: false,
    languages: ['en'],
    displayNumber: 0,
    description: '',
    homepage: '',
    version: '',
    checksum: null,
    tags: [],
    expires: 0,
    timeUpdated: 0,
    trusted: false,
    ...overrides,
  };
}

export function makeCustomFilterMetadata(
  overrides: Partial<ExtensionCustomFilterMetadata> = {},
): ExtensionCustomFilterMetadata {
  return {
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
    ...overrides,
  };
}

export function makeGroupEntry(overrides: Partial<ExtensionGroupEntry> = {}): ExtensionGroupEntry {
  return {
    groupId: 1,
    groupName: 'Group 1',
    groupDescription: '',
    displayNumber: 0,
    enabled: true,
    touched: false,
    filters: [],
    ...overrides,
  };
}

export interface FakeSentMessage {
  type: ExtensionMessageType;
  data: unknown;
  options?: { timeoutMs?: number; signal?: AbortSignal };
}

export interface FakeOperationBridgeOptions {
  storage?: Record<string, unknown>;
  locale?: { uiLanguage: string; languages: string[] };
  send?: (
    type: ExtensionMessageType,
    data: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } | undefined,
    storage: Record<string, unknown>,
    sent: FakeSentMessage[],
  ) => Promise<unknown> | unknown;
  readStorage?: (
    keys: string[] | null | undefined,
    storage: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface FakeOperationBridge {
  bridge: ExtensionBridge;
  page: ExtensionOperationPage;
  send: ReturnType<typeof vi.fn>;
  readStorage: ReturnType<typeof vi.fn>;
  getLocale: ReturnType<typeof vi.fn>;
  waitForAppInitialized: ReturnType<typeof vi.fn>;
  runOperation: ReturnType<typeof vi.fn>;
  storage: Record<string, unknown>;
  sent: FakeSentMessage[];
}

export function createFakeOperationBridge(
  options: FakeOperationBridgeOptions = {},
): FakeOperationBridge {
  const storage = options.storage ?? {};
  const sent: FakeSentMessage[] = [];
  const send = vi.fn(
    async (
      type: ExtensionMessageType,
      data: unknown,
      sendOptions: { timeoutMs?: number; signal?: AbortSignal } | undefined,
    ): Promise<unknown> => {
      sent.push({ type, data, options: sendOptions });
      if (options.send) {
        return await options.send(type, data, sendOptions, storage, sent);
      }
      if (type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
        return true;
      }
      return {};
    },
  );
  const readStorage = vi.fn(async (keys?: string[] | null) => {
    if (options.readStorage) {
      return await options.readStorage(keys, storage);
    }
    return storage;
  });
  const getLocale = vi.fn(
    async () => options.locale ?? { uiLanguage: 'en-US', languages: ['en-US', 'en'] },
  );
  const waitForAppInitialized = vi.fn(async () => undefined);
  const page: ExtensionOperationPage = {
    send: send as unknown as ExtensionOperationPage['send'],
    readStorage,
    getLocale,
    waitForAppInitialized,
  };
  const runOperation = vi.fn(
    async (
      operation: (operationPage: ExtensionOperationPage) => Promise<unknown>,
      _options?: { signal?: AbortSignal },
    ) => operation(page),
  );
  const bridge = { runOperation } as unknown as ExtensionBridge;
  return {
    bridge,
    page,
    send,
    readStorage,
    getLocale,
    waitForAppInitialized,
    runOperation,
    storage,
    sent,
  };
}
