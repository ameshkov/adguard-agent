import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolResult } from '../../src/shared/types.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import { execContainer, listManagedContainers, removeContainer } from './helpers/docker.js';
import { closePortForwarders, startMcpHost, type HostHandle } from './helpers/mcp-host.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
const fixtures: FixtureServer[] = [];

function newWorkspace(): string {
  const workspace = realpathSync(mkdtempSync(path.join(repoRoot, '.integration-workspace-')));
  workspaces.push(workspace);
  return workspace;
}

function newSessionName(): string {
  const sessionName = 'it-' + randomUUID().slice(0, 8);
  sessionNames.add(sessionName);
  return sessionName;
}

async function spawnHost(options: Parameters<typeof startMcpHost>[0]): Promise<HostHandle> {
  const host = await startMcpHost(options);
  hosts.push(host);
  return host;
}

function firstText(result: ToolResult): string {
  const block = result.content[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error('expected a text tool result');
  }
  return block.text;
}

function expectToolSuccess(result: ToolResult, label: string): void {
  expect(result.isError, label + ': ' + JSON.stringify(result)).not.toBe(true);
}

describe('workspace file containment', () => {
  afterEach(async () => {
    for (const host of hosts.splice(0).reverse()) {
      await host.close().catch(() => undefined);
    }
    for (const sessionName of sessionNames) {
      try {
        const containers = await listManagedContainers(sessionName);
        for (const container of containers) {
          await removeContainer(container.id).catch(() => undefined);
        }
      } catch {
        // Ignore cleanup errors for sessions that never started.
      }
    }
    sessionNames.clear();
    for (const fixture of fixtures.splice(0)) {
      await fixture.close().catch(() => undefined);
    }
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await closePortForwarders();
  });

  it('uploads a file from /work and writes explicit files under /work and automatic output under /work/.adguard-agent-mcp', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    writeFileSync(path.join(workspace, 'upload.txt'), 'fixture upload content');
    const host = await spawnHost({
      workspace,
      sessionName,
      addHosts: ['host.docker.internal:host-gateway'],
    });

    const navigated = await host.callTool('browser_navigate', { url: fixture.uploadUrl });
    expectToolSuccess(navigated, 'navigate');
    const isolated = await host.callTool('browser_evaluate', {
      function:
        '() => document.documentElement.dataset.pageGlobalPresent === "true" && ' +
        'typeof window.__fixturePageGlobal === "undefined"',
      format: 'json',
    });
    expectToolSuccess(isolated, 'evaluate isolated world');
    expect(firstText(isolated)).toContain('true');
    const clicked = await host.callTool('browser_click', {
      element: 'file input',
      target: '#file-input',
    });
    expectToolSuccess(clicked, 'click file input');
    const uploaded = await host.callTool('browser_file_upload', { paths: ['/work/upload.txt'] });
    expectToolSuccess(uploaded, 'upload');
    const evaluated = await host.callTool('browser_evaluate', {
      function: '() => document.documentElement.dataset.uploadedFile ?? null',
      format: 'json',
    });
    expectToolSuccess(evaluated, 'evaluate uploaded file');
    expect(firstText(evaluated)).toContain('upload.txt');

    const relativeShot = await host.callTool('browser_take_screenshot', {
      filename: 'inside-relative.png',
      type: 'png',
    });
    expectToolSuccess(relativeShot, 'relative screenshot');
    const absoluteShot = await host.callTool('browser_take_screenshot', {
      filename: '/work/inside-absolute.png',
      type: 'png',
    });
    expectToolSuccess(absoluteShot, 'absolute screenshot');
    const evalFile = await host.callTool('browser_evaluate', {
      function: '() => ({ contained: true })',
      filename: 'inside-eval.json',
      format: 'json',
    });
    expectToolSuccess(evalFile, 'evaluate to file');

    const automaticShot = await host.callTool('browser_take_screenshot', { type: 'png' });
    expectToolSuccess(automaticShot, 'automatic screenshot');

    expect(existsSync(path.join(workspace, 'upload.txt'))).toBe(true);
    expect(existsSync(path.join(workspace, 'inside-relative.png'))).toBe(true);
    expect(existsSync(path.join(workspace, 'inside-absolute.png'))).toBe(true);
    expect(existsSync(path.join(workspace, 'inside-eval.json'))).toBe(true);
    const outputDir = path.join(workspace, '.adguard-agent-mcp');
    expect(existsSync(path.join(outputDir, '.gitignore'))).toBe(true);
    expect(
      readdirSync(outputDir).some((name) => name.startsWith('page-') && name.endsWith('.png')),
    ).toBe(true);
  }, 240_000);

  it('rejects file uploads outside work through absolute paths, parent traversal, and symlinks', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    symlinkSync('/etc/hostname', path.join(workspace, 'escape-link.txt'));
    const host = await spawnHost({
      workspace,
      sessionName,
      addHosts: ['host.docker.internal:host-gateway'],
    });
    const navigated = await host.callTool('browser_navigate', { url: fixture.uploadUrl });
    expectToolSuccess(navigated, 'navigate');
    const clicked = await host.callTool('browser_click', {
      element: 'file input',
      target: '#file-input',
    });
    expectToolSuccess(clicked, 'click file input');

    for (const uploadPath of ['/etc/hostname', '../outside-upload.txt', '/work/escape-link.txt']) {
      const result = await host.callTool('browser_file_upload', { paths: [uploadPath] });
      expect(result.isError, uploadPath + ': ' + JSON.stringify(result)).toBe(true);
      const text = firstText(result);
      expect(text).toMatch(/File access denied/i);
      expect(text).toMatch(/outside allowed roots/i);
    }

    const cancelled = await host.callTool('browser_file_upload', {});
    expectToolSuccess(cancelled, 'cancel file chooser');
    const evaluated = await host.callTool('browser_evaluate', {
      function: '() => document.documentElement.dataset.uploadedFile ?? null',
      format: 'json',
    });
    expectToolSuccess(evaluated, 'evaluate uploaded file');
    const valueText = firstText(evaluated);
    expect(valueText).toContain('null');
    expect(valueText).not.toMatch(/hostname|outside-upload|escape-link/);
  }, 240_000);

  it('rejects screenshot, evaluation, and snapshot output outside work through absolute paths, traversal, and symlinks', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    symlinkSync('/tmp/escape-file.png', path.join(workspace, 'escape-file.png'));
    symlinkSync('/tmp', path.join(workspace, 'escape-dir'));
    const host = await spawnHost({
      workspace,
      sessionName,
      addHosts: ['host.docker.internal:host-gateway'],
    });
    const navigated = await host.callTool('browser_navigate', { url: fixture.url });
    expectToolSuccess(navigated, 'navigate');

    for (const filename of [
      '/tmp/escape-abs.png',
      '../escape-parent.png',
      'escape-file.png',
      'escape-dir/out.png',
    ]) {
      const result = await host.callTool('browser_take_screenshot', {
        filename,
        type: 'png',
      });
      expect(result.isError, filename + ': ' + JSON.stringify(result)).toBe(true);
      expect(firstText(result)).toMatch(/File access denied|outside allowed roots/i);
    }

    for (const filename of ['/tmp/escape-eval.json', '../escape-eval.json']) {
      const result = await host.callTool('browser_evaluate', {
        function: '() => ({ escaped: true })',
        filename,
        format: 'json',
      });
      expect(result.isError, filename + ': ' + JSON.stringify(result)).toBe(true);
      expect(firstText(result)).toMatch(/File access denied|outside allowed roots/i);
    }

    const snapshot = await host.callTool('browser_snapshot', {
      filename: '../escape-snapshot.yml',
    });
    expect(snapshot.isError, JSON.stringify(snapshot)).toBe(true);
    expect(firstText(snapshot)).toMatch(/File access denied|outside allowed roots/i);

    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const checkScript = [
      "const fs = require('fs');",
      'const paths = [',
      "  '/tmp/escape-abs.png',",
      "  '/tmp/escape-file.png',",
      "  '/tmp/escape-eval.json',",
      "  '/tmp/out.png',",
      "  '/escape-parent.png',",
      "  '/escape-eval.json',",
      "  '/escape-snapshot.yml',",
      '];',
      'process.stdout.write(JSON.stringify(paths.filter((entry) => fs.existsSync(entry))));',
    ].join(' ');
    const checked = await execContainer(containers[0]!.id, ['node', '-e', checkScript]);
    expect(checked.code, checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout.trim())).toEqual([]);
    const entries = readdirSync(workspace);
    expect(entries).toContain('escape-dir');
    expect(entries).toContain('escape-file.png');
    for (const escaped of [
      'escape-parent.png',
      'escape-abs.png',
      'escape-eval.json',
      'escape-snapshot.yml',
      'out.png',
    ]) {
      expect(entries).not.toContain(escaped);
    }
  }, 240_000);

  it('rejects file URL navigation outside work', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({
      workspace,
      sessionName,
      addHosts: ['host.docker.internal:host-gateway'],
    });
    const navigated = await host.callTool('browser_navigate', { url: fixture.url });
    expectToolSuccess(navigated, 'navigate');
    const fileNavigation = await host.callTool('browser_navigate', {
      url: 'file:///etc/hostname',
    });
    expect(fileNavigation.isError, JSON.stringify(fileNavigation)).toBe(true);
    const text = firstText(fileNavigation);
    expect(text).toMatch(/blocked/i);
    expect(text).toContain('file:///etc/hostname');
  }, 240_000);
});
