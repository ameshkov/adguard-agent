import type { KnipConfig } from 'knip';

const config: KnipConfig = {
  workspaces: {
    '.': {
      entry: ['src/cli.ts!', 'src/worker/main.ts!'],
      project: ['src/**/*.ts!', '!src/**/*.test.ts'],
    },
    qa: {
      entry: [
        'scripts/bdd/check-gherkin-ids.ts!',
        'scripts/bdd/run-tests.ts!',
        'scripts/fixture-server.ts!',
        'scripts/mcp-call.ts!',
      ],
      project: ['scripts/**/*.ts!'],
      ignoreBinaries: ['route'],
    },
  },
  tags: ['-internal'],
};

export default config;
