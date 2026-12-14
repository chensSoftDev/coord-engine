import { createStore, requirePositionals } from './helpers.mjs';
import { milestones } from '../iteration.mjs';
import { requirementDocuments } from '../requirements.mjs';
import { syncBacklogFromCoordination } from '../backlog-projection.mjs';

export default {
  command: 'backlog',
  summary: 'Regenerate the full BACKLOG projection from coordination facts',
  subcommands: [
    {
      key: 'backlog milestones',
      usage: 'backlog milestones [--version <version>]',
      summary: 'Read delivery milestones grouped by version, collapsing closed requirements',
      options: ['version'],
      handler: async ({ parsed, ctx: { env, clock } }) => {
        requirePositionals(parsed, ['milestones']);
        const snapshot = await createStore(env, clock).readSnapshot();
        const groups = milestones(requirementDocuments(snapshot))
          .filter(row => !parsed.options.version || row.version === parsed.options.version);
        return { message: 'delivery milestones', data: { groups } };
      },
    },
    {
      key: 'backlog generate',
      usage: 'backlog generate [--check]',
      summary: 'Synchronize every coordinated requirement row in BACKLOG.md',
      options: ['check'],
      handler: async ({ parsed, ctx }) => {
        const { env, clock, cwd } = ctx;
        requirePositionals(parsed, ['generate']);
        const snapshot = await createStore(env, clock).readSnapshot();
        const result = syncBacklogFromCoordination({
          cwd,
          snapshot,
          check: parsed.options.check === true,
        });
        return {
          message: result.changed ? 'regenerated BACKLOG.md' : 'BACKLOG.md is synchronized',
          data: result,
        };
      },
    },
  ],
};
