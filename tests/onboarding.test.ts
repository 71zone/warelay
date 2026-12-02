import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, setBrowserMcpUrl } from '../src/infrastructure/config.js';
import { OnboardingCancelled, prepareOnboarding, type OnboardingDependencies } from '../src/onboarding/index.js';
import { checkpoint, completeSetup, readSetupState, writeSetupState } from '../src/onboarding/state.js';
import { loadState } from './support/core-fixtures.js';
import { nativeEndpoint, scriptedIO, withConfig } from './support/onboarding-fixtures.js';

const signal = new AbortController().signal;
const refuse = (): never => { throw new Error('That prompt should not appear'); };
const silent = scriptedIO([[/./, '']]);
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

function managed(endpoint: () => string, failures = 0): Partial<OnboardingDependencies> & { starts: number } {
  let remaining = failures;
  const dependencies = {
    starts: 0,
    ensureBrowser: async () => {
      dependencies.starts++;
      if (remaining-- > 0) throw new Error('Docker is not running.');
      return { endpoint: endpoint(), viewerUrl: 'http://127.0.0.1:41080/', containerName: 'warelay-test' };
    },
    openUrl: async () => {},
    saveEndpoint: setBrowserMcpUrl,
    reload: loadConfig,
  };
  return dependencies;
}

test('setup progress is private, validated and never overwritten when it is invalid or from a newer version', async () => {
  await withConfig(async config => {
    assert.equal(await readSetupState(config.dataDir), null);
    await writeSetupState(config.dataDir, checkpoint({ mode: 'native' }, 'whatsapp'));
    assert.equal((await stat(join(config.dataDir, 'onboarding.json'))).mode & 0o777, 0o600);
    assert.equal((await readSetupState(config.dataDir))?.stage, 'whatsapp');

    for (const bad of ['{ nope', JSON.stringify({ version: 2, stage: 'complete' }), JSON.stringify({ version: 1, stage: 'whatsapp', updatedAt: 1 }), JSON.stringify({ version: 1, stage: 'chatgpt', browser: { mode: 'docker' }, updatedAt: 1 }), JSON.stringify({ version: 1, stage: 'contact', browser: { mode: 'native' }, updatedAt: 1, completedAt: 1 })]) {
      await writeFile(join(config.dataDir, 'onboarding.json'), bad);
      await assert.rejects(() => readSetupState(config.dataDir));
      await assert.rejects(() => prepareOnboarding(config, { force: false, io: silent, signal }));
      assert.equal(await readFile(join(config.dataDir, 'onboarding.json'), 'utf8'), bad);
    }
  });
});

test('a first run records pending setup before any routing state exists, and the state file it later creates does not make it look legacy', async () => {
  await withConfig(async config => {
    const interrupted = new AbortController();
    const io = scriptedIO([[/Choose 1 or 2/, () => { interrupted.abort(); throw new OnboardingCancelled(); }]]);
    await assert.rejects(() => prepareOnboarding(config, { force: false, io, signal: interrupted.signal }), OnboardingCancelled);
    assert.equal((await readSetupState(config.dataDir))?.stage, 'browser');
    assert.equal(await exists(join(config.dataDir, 'state.json')), false);

    await loadState(config.dataDir);
    assert.equal(await exists(join(config.dataDir, 'state.json')), true);
    const resumed = await prepareOnboarding(config, { force: false, io: scriptedIO([[/Choose 1 or 2/, '1'], [/different local BrowserOS/, '']]), signal });
    assert.equal(resumed.setup?.stage, 'chatgpt');
    assert.equal(resumed.config.browserMcpUrl, nativeEndpoint);
  });
});

test('installs that predate onboarding keep their startup without prompts or markers, until setup is forced', async () => {
  for (const legacy of ['state', 'login'] as const) {
    await withConfig(async config => {
      if (legacy === 'state') await loadState(config.dataDir);
      else { await mkdir(join(config.dataDir, 'whatsapp')); await writeFile(join(config.dataDir, 'whatsapp', 'creds.json'), '{}'); }
      const plan = await prepareOnboarding(config, { force: false, io: { write: refuse, ask: refuse }, signal });
      assert.deepEqual([plan.setup, plan.config], [null, config]);
      assert.equal(await readSetupState(config.dataDir), null);
      const forced = await prepareOnboarding(config, { force: true, io: scriptedIO([[/Choose 1 or 2/, '1'], [/different local BrowserOS/, '']]), signal });
      assert.equal(forced.setup?.stage, 'chatgpt');
    });
  }
});


test('choosing the managed browser points the config at its endpoint, and a later switch back to native restores the original endpoint', async () => {
  await withConfig(async config => {
    const docker = managed(() => 'http://127.0.0.1:41090/mcp');
    const first = await prepareOnboarding(config, { force: false, io: scriptedIO([[/Choose 1 or 2/, '2']]), signal, dependencies: docker });
    assert.equal(first.config.browserMcpUrl, 'http://127.0.0.1:41090/mcp');
    assert.equal((await loadConfig(config.path)).browserMcpUrl, 'http://127.0.0.1:41090/mcp');
    assert.deepEqual(first.setup?.stage === 'chatgpt' && first.setup.browser, { mode: 'docker', nativeEndpoint });
    assert.equal(first.viewerUrl, 'http://127.0.0.1:41080/');
    await writeSetupState(config.dataDir, completeSetup({ mode: 'docker', nativeEndpoint }));

    const switched = await prepareOnboarding(first.config, { force: true, io: scriptedIO([[/Choose 1 or 2/, '1'], [/different local BrowserOS/, '']]), signal, dependencies: docker });
    assert.equal(switched.config.browserMcpUrl, nativeEndpoint);
    assert.equal((await loadConfig(config.path)).browserMcpUrl, nativeEndpoint);
    assert.deepEqual(switched.setup?.stage === 'chatgpt' && switched.setup.browser, { mode: 'native' });
    const saved = await readSetupState(config.dataDir);
    assert.deepEqual(saved?.stage === 'chatgpt' && saved.browser, { mode: 'native' });
  });
});

test('a setup interrupted after choosing Docker resumes at its checkpoint with the managed browser running again', async () => {
  await withConfig(async config => {
    await writeSetupState(config.dataDir, checkpoint({ mode: 'docker', nativeEndpoint }, 'whatsapp'));
    const docker = managed(() => 'http://127.0.0.1:41300/mcp');
    const plan = await prepareOnboarding(config, { force: false, io: silent, signal, dependencies: docker });
    assert.equal(plan.setup?.stage, 'whatsapp');
    assert.equal(plan.config.browserMcpUrl, 'http://127.0.0.1:41300/mcp');
    assert.equal(docker.starts, 1);
  });
});

