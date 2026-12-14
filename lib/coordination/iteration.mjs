import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Rules contain paths and selectors only. Never run commands from project
// configuration or copy the text of every matching document into the prompt.
export function iterationContext({ cwd, requirement, config }) {
  const path = join(cwd, '.agents/skills-config.json');
  if (!config) {
    if (!existsSync(path)) return null;
    try { config = JSON.parse(readFileSync(path, 'utf8')).iteration; }
    catch { return { warning: 'Invalid .agents/skills-config.json' }; }
  }
  if (!config) return null;
  try {
    const files = requirement.resources?.files ?? [];
    const services = new Set([...(requirement.services ?? []), ...(requirement.resources?.services ?? [])]);
    const skills = new Set(), documents = new Set();
    for (const rule of config.rules) {
      if (rule.stages && !rule.stages.includes(requirement.lifecycle)) continue;
      if (rule.profiles && !rule.profiles.includes(requirement.deliveryProfile)) continue;
      if ((rule.services || rule.paths || rule.terms || rule.ux)
        && !rule.services?.some(name => services.has(name))
        && !rule.paths?.some(prefix => files.some(file => file.startsWith(prefix)))
        && !rule.terms?.some(word => requirement.title?.includes(word))
        && rule.ux !== (requirement.uxImpact ?? 'none')) continue;
      for (const key of rule.skills ?? []) skills.add(config.skills[key]);
      for (const doc of rule.documents ?? []) documents.add(doc);
    }
    const paths = [...skills, ...documents];
    if (paths.some(p => typeof p !== 'string' || !/^[\w./-]+\.md$/.test(p)
      || p.startsWith('/') || p.split('/').includes('..'))) throw new Error('invalid path');
    return { skills: [...skills], documents: [...documents], missing: paths.filter(p => !existsSync(join(cwd, p))) };
  } catch { return { warning: 'Invalid iteration routing rules in .agents/skills-config.json' }; }
}

// Read-only, compact alternative to materializing every historical BACKLOG row.
export function milestones(requirements) {
  const groups = new Map();
  for (const r of requirements) {
    const version = r.version ?? 'unassigned';
    if (!groups.has(version)) groups.set(version, { version, total: 0, closed: 0, active: [] });
    const row = groups.get(version);
    row.total++;
    if (['done', 'cancelled'].includes(r.lifecycle)) { row.closed++; continue; }
    const events = r.lifecycleHistory ?? [];
    const reached = ['in_dev', 'testing', 'user_acceptance', 'test_passed', 'merged', 'prod_deployed']
      .filter(state => events.some(event => event.to === state)).map(state => ({
        state, at: events.findLast(event => event.to === state).at,
      }));
    row.active.push({ id: r.id, title: r.title, lifecycle: r.lifecycle, reached, dependsOn: r.dependsOn ?? [] });
  }
  return [...groups.values()].sort((a,b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
}
