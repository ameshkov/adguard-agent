import { describe, expect, it } from 'vitest';
import {
  assertManagedSessionLabels,
  buildContainerLabels,
  buildSessionKey,
  containerNameFor,
  parseContainerInspect,
  parseImageId,
  slugForSession,
  volumeNameFor,
} from '../../../src/host/session.js';

describe('host session', () => {
  it('buildSessionKey joins canonical workspace and session with a null byte', () => {
    expect(buildSessionKey('/abs/workspace', 'default')).toBe('/abs/workspace\0default');
    expect(buildSessionKey('/work/a b', 's-1')).toBe('/work/a b\0s-1');
  });

  it('containerNameFor uses lower-case slug capped at 24 characters and first 12 SHA-256 hex characters', () => {
    expect(slugForSession('My.Session_Name-1234567890abcdefXYZ')).toBe('my.session_name-12345678');
    expect(containerNameFor('/abs/workspace', 'Test.Session')).toBe(
      'adguard-agent-test.session-9edcf52e192e',
    );
    const longName = containerNameFor('/abs/workspace', 'My.Session_Name-1234567890abcdefXYZ');
    expect(longName).toBe('adguard-agent-my.session_name-12345678-d855a30e808b');
    expect(longName).toMatch(/^adguard-agent-[a-z0-9._-]{1,24}-[0-9a-f]{12}$/);
  });

  it('buildContainerLabels emits every managed label with exact values', () => {
    const labels = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      uid: 501,
      gid: 20,
    });
    expect(labels).toEqual({
      'adguard-agent.managed': 'true',
      'adguard-agent.session': 'sess',
      'adguard-agent.workspace': '/abs/work',
      'adguard-agent.persistent': 'false',
      'adguard-agent.image': 'img:tag',
      'adguard-agent.uid': '501',
      'adguard-agent.gid': '20',
    });
    expect(Object.keys(labels)).toEqual([
      'adguard-agent.managed',
      'adguard-agent.session',
      'adguard-agent.workspace',
      'adguard-agent.persistent',
      'adguard-agent.image',
      'adguard-agent.uid',
      'adguard-agent.gid',
    ]);
  });

  it('parseContainerInspect reads id, image id, running state, labels, host port, and token', () => {
    const id = 'sha256:' + 'a'.repeat(64);
    const output = [
      {
        Id: 'container-123',
        Name: '/container-123',
        Image: id,
        State: { Running: true },
        Config: {
          Labels: {
            'adguard-agent.managed': 'true',
            'adguard-agent.session': 'sess',
          },
          Env: [
            'HOME=/tmp/adguard-agent-home',
            'ADGUARD_WORKER_TOKEN=super-secret',
            'ADGUARD_PROFILE_DIR=/tmp/profile',
          ],
        },
        NetworkSettings: {
          Ports: {
            '8765/tcp': [{ HostIp: '127.0.0.1', HostPort: '49152' }],
          },
        },
      },
    ];
    expect(parseContainerInspect(output)).toEqual({
      id: 'container-123',
      name: 'container-123',
      imageId: id,
      running: true,
      labels: {
        'adguard-agent.managed': 'true',
        'adguard-agent.session': 'sess',
      },
      hostPort: 49152,
      token: 'super-secret',
    });
  });

  it('buildContainerLabels sets persistent true and false with exact label order and values', () => {
    const withPersistent = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      persistent: true,
      uid: 501,
      gid: 20,
    });
    expect(withPersistent).toEqual({
      'adguard-agent.managed': 'true',
      'adguard-agent.session': 'sess',
      'adguard-agent.workspace': '/abs/work',
      'adguard-agent.persistent': 'true',
      'adguard-agent.image': 'img:tag',
      'adguard-agent.uid': '501',
      'adguard-agent.gid': '20',
    });
    expect(Object.keys(withPersistent)).toEqual([
      'adguard-agent.managed',
      'adguard-agent.session',
      'adguard-agent.workspace',
      'adguard-agent.persistent',
      'adguard-agent.image',
      'adguard-agent.uid',
      'adguard-agent.gid',
    ]);
    const temporary = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      persistent: false,
      uid: 501,
      gid: 20,
    });
    expect(temporary['adguard-agent.persistent']).toBe('false');
  });

  it('volumeNameFor hashes the session key to adguard-agent-data-<hash12>', () => {
    expect(volumeNameFor('/abs/workspace', 'default')).toBe('adguard-agent-data-34553b085642');
    expect(volumeNameFor('/abs/work', 'sess')).toBe('adguard-agent-data-5ce2c84bf934');
    expect(volumeNameFor('/abs/workspace', 'default')).not.toBe(
      volumeNameFor('/abs/workspace', 'other'),
    );
    expect(volumeNameFor('/abs/workspace', 'default')).not.toBe(
      volumeNameFor('/abs/other', 'default'),
    );
  });

  it('assertManagedSessionLabels rejects non-managed, wrong session, wrong workspace, and wrong container name containers with conflict and the container name', () => {
    const container = {
      id: 'cid',
      name: 'adguard-agent-sess-0123456789ab',
      imageId: 'sha256:' + 'a'.repeat(64),
      running: true,
      labels: {
        'adguard-agent.managed': 'true',
        'adguard-agent.session': 'sess',
        'adguard-agent.workspace': '/abs/work',
      },
    };
    const expected = {
      workspace: '/abs/work',
      sessionName: 'sess',
      containerName: 'adguard-agent-sess-0123456789ab',
    };
    expect(() => assertManagedSessionLabels(container, expected)).not.toThrow();
    const cases = [
      { ...container, labels: { ...container.labels, 'adguard-agent.managed': 'false' } },
      { ...container, labels: { ...container.labels, 'adguard-agent.session': 'other' } },
      { ...container, labels: { ...container.labels, 'adguard-agent.workspace': '/abs/other' } },
      { ...container, name: 'unrelated-container' },
    ];
    for (const candidate of cases) {
      try {
        assertManagedSessionLabels(candidate, expected);
        throw new Error('expected conflict');
      } catch (error) {
        expect(error).toMatchObject({ prefix: '[conflict]' });
        expect((error as Error).message).toContain(candidate.name);
      }
    }
  });

  it('parseContainerInspect reads container name from Docker Name and strips the leading slash', () => {
    const output = [
      {
        Id: 'container-123',
        Name: '/container-123',
        Image: 'sha256:' + 'a'.repeat(64),
        State: { Running: true },
        Config: {},
      },
    ];
    expect(parseContainerInspect(output).name).toBe('container-123');
    expect(() => parseContainerInspect([{ ...output[0], Name: '' }])).toThrow();
    expect(() => parseContainerInspect([{ ...output[0], Name: '/' }])).toThrow();
  });

  it('parseImageId accepts trimmed sha256 ids and rejects empty values', () => {
    const id = 'sha256:' + 'b'.repeat(64);
    expect(parseImageId('  ' + id + '\n')).toBe(id);
    expect(() => parseImageId('')).toThrow();
    expect(() => parseImageId('   \n')).toThrow();
  });
});
