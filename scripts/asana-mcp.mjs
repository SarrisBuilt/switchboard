#!/usr/bin/env node
// Asana for a chat Gemini runs: read workspaces, projects, tasks and their stories; create and
// update tasks and add comments. Every update returns the fields as they were, for undo. The personal access token is
// read here from an .env file with an ASANA_PAT line (SB_ASANA_ENV), or from a file holding only it (SB_ASANA_PAT_FILE); it never
// goes on a command line or into a URL, and is scrubbed from every reply and error.
// MCP over stdio, one JSON-RPC message per line. Given to eligible Gemini-run chats only (server/crew.ts workspaceServers).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolError, bool, id, int, loopbackBase, makeRedactor, request, serve, str } from './lib/mcp-stdio.mjs';

const ENV_FILE = path.join(os.homedir(), '.config/switchboard/asana.env');
const GID = /^\d{1,30}$/;
const TASK_FIELDS = 'name,notes,completed,completed_at,due_on,due_at,assignee.name,assignee.email,projects.name,permalink_url,created_at,modified_at,tags.name,memberships.section.name,parent.name';
const LIST_FIELDS = 'name,completed,due_on,assignee.name,permalink_url,modified_at';

/** The token from a file: a bare token, or a .env line ASANA_PAT=... (quotes allowed). */
export function readPat(file, { envStyle }) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw new ToolError('Asana is not set up here: the token file cannot be read. Nothing was done.'); }
  let v = '';
  const line = text.split('\n').find((l) => /^\s*(export\s+)?ASANA_PAT\s*=/.test(l));
  if (line) v = line.slice(line.indexOf('=') + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  else if (!envStyle) v = text.trim();
  if (v.length < 16 || /\s/.test(v)) throw new ToolError('Asana is not set up here: no ASANA_PAT found. Nothing was done.');
  return v;
}

const S = (description) => ({ type: 'string', description });
const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const PAGED = ' One page per call: truncated true means there is more; pass nextOffset back as offset for the next page.';
const offsetProp = { offset: S('nextOffset from the previous page, to continue.') };
export const TOOLS = [
  { name: 'asana_list_workspaces', description: `Asana workspaces: gid and name.${PAGED}`, inputSchema: obj({ ...offsetProp }) },
  { name: 'asana_list_projects', description: `Projects in a workspace.${PAGED}`, inputSchema: obj({ workspaceGid: S('Workspace gid.'), archived: { type: 'boolean', description: 'Archived ones instead. Default false.' }, ...offsetProp }, ['workspaceGid']) },
  { name: 'asana_list_project_tasks', description: `Tasks in a project. completedSince "now" = open tasks only; an ISO date = open plus those completed since.${PAGED}`,
    inputSchema: obj({ projectGid: S('Project gid.'), completedSince: S('"now" or an ISO date.'), limit: { type: 'integer', description: '1 to 100 per page, default 50.' }, ...offsetProp }, ['projectGid']) },
  { name: 'asana_search_tasks', description: 'Search tasks in a workspace by text, assignee ("me" or a user gid), completion and projects.',
    inputSchema: obj({ workspaceGid: S('Workspace gid.'), text: S('Words to find.'), assignee: S('"me" or a user gid.'), completed: { type: 'boolean' }, projects: { type: 'array', items: { type: 'string' }, description: 'Project gids.' }, limit: { type: 'integer', description: '1 to 100, default 30.' } }, ['workspaceGid']) },
  { name: 'asana_get_task', description: 'One task in full: name, notes, status, dates, assignee, projects, section, tags, link.', inputSchema: obj({ taskGid: S('Task gid.') }, ['taskGid']) },
  { name: 'asana_get_task_stories', description: `A task's comments and history, oldest first.${PAGED}`, inputSchema: obj({ taskGid: S('Task gid.'), limit: { type: 'integer', description: '1 to 100 per page, default 30.' }, ...offsetProp }, ['taskGid']) },
  { name: 'asana_create_task', description: 'Create a task. Undo: mark it completed or delete it in Asana.',
    inputSchema: obj({ workspaceGid: S('Workspace gid.'), name: S('Task name.'), notes: S('Description.'), projectGids: { type: 'array', items: { type: 'string' } }, dueOn: S('YYYY-MM-DD.'), assignee: S('"me" or a user gid.') }, ['workspaceGid', 'name']) },
  { name: 'asana_update_task', description: 'Change a task\'s name, notes, completed, due date or assignee. Returns prior (those fields as they were) and updated; undo = the same call with prior. dueOn or assignee null clears it.',
    inputSchema: obj({ taskGid: S('Task gid.'), name: S('New name.'), notes: S('New description (replaces the old one).'), completed: { type: 'boolean' }, dueOn: { type: ['string', 'null'], description: 'YYYY-MM-DD or null.' }, assignee: { type: ['string', 'null'], description: '"me", a user gid, or null.' } }, ['taskGid']) },
  { name: 'asana_add_comment', description: 'Add a comment to a task. Followers of the task are notified by Asana, so word it for them.', inputSchema: obj({ taskGid: S('Task gid.'), text: S('Comment text.') }, ['taskGid', 'text']) },
];

const gid = (a, k, required = true) => id(a, k, { required, re: GID });
const dueOn = (v) => {
  if (v === null) return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw new ToolError('dueOn must be YYYY-MM-DD.');
  return v;
};
const assignee = (v) => {
  if (v === null) return null;
  if (typeof v !== 'string' || !(v === 'me' || GID.test(v))) throw new ToolError('assignee must be "me" or a user gid.');
  return v;
};

/** The tools over an injected fetch and token source (tests pass fakes). */
export function createAsana({ fetchImpl = globalThis.fetch, pat, apiBase = '' } = {}) {
  const redact = makeRedactor();
  const token = () => { const t = pat(); redact.add(t); return t; };
  const base = apiBase ? `${apiBase}/app.asana.com/api/1.0` : 'https://app.asana.com/api/1.0';
  /** The whole answer ({ data, next_page }). */
  async function raw(method, p, { q, data } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q ?? {})) if (v !== undefined && v !== null) qs.append(k, String(v));
    const s = qs.toString();
    const t = token();
    const r = await request(fetchImpl, `${base}${p}${s ? `?${s}` : ''}`, { method, redact, label: `Asana ${method} ${p.slice(0, 60)}`,
      headers: { authorization: `Bearer ${t}`, accept: 'application/json', ...(data ? { 'content-type': 'application/json' } : {}) },
      body: data ? JSON.stringify({ data }) : undefined });
    return r;
  }
  const api = async (method, p, o) => (await raw(method, p, o))?.data;
  /** One page of a list: Asana's next_page.offset comes back as nextOffset (null on the last page), never dropped. */
  async function page(p, q, key, map) {
    const r = await raw('GET', p, { q });
    const nextOffset = r?.next_page?.offset ?? null;
    return { [key]: (r?.data ?? []).map(map), nextOffset, truncated: nextOffset !== null };
  }
  const offset = (a) => {
    const v = str(a, 'offset', { max: 2000 });
    if (v !== undefined && !/^[\w.+/=-]+$/.test(v)) throw new ToolError('offset must be the nextOffset a list returned.');
    return v;
  };
  const short = (t) => t && { gid: t.gid, name: t.name, completed: t.completed, due_on: t.due_on, assignee: t.assignee?.name ?? null, link: t.permalink_url, modified_at: t.modified_at };

  const handlers = {
    asana_list_workspaces: (a) => page('/workspaces', { opt_fields: 'name', limit: 100, offset: offset(a) }, 'workspaces', (w) => ({ gid: w.gid, name: w.name })),
    asana_list_projects: (a) => page('/projects', { workspace: gid(a, 'workspaceGid'), archived: bool(a, 'archived', false), limit: 100, opt_fields: 'name,archived,team.name,permalink_url', offset: offset(a) },
      'projects', (p) => ({ gid: p.gid, name: p.name, archived: p.archived, team: p.team?.name, link: p.permalink_url })),
    asana_list_project_tasks: async (a) => {
      const since = str(a, 'completedSince', { max: 40 });
      if (since !== undefined && since !== 'now' && Number.isNaN(Date.parse(since))) throw new ToolError('completedSince must be "now" or an ISO date.');
      return page(`/projects/${gid(a, 'projectGid')}/tasks`, { completed_since: since, limit: int(a, 'limit', 50, 1, 100), opt_fields: LIST_FIELDS, offset: offset(a) }, 'tasks', short);
    },
    asana_search_tasks: async (a) => {
      const projects = a?.projects;
      if (projects !== undefined && (!Array.isArray(projects) || !projects.every((p) => typeof p === 'string' && GID.test(p)))) throw new ToolError('projects must be a list of project gids.');
      const who = a?.assignee === undefined ? undefined : assignee(a.assignee);
      const completed = bool(a, 'completed', undefined);
      return { tasks: (await api('GET', `/workspaces/${gid(a, 'workspaceGid')}/tasks/search`, { q: { text: str(a, 'text', { max: 500 }), 'assignee.any': who ?? undefined,
        completed, 'projects.any': projects?.length ? projects.join(',') : undefined, limit: int(a, 'limit', 30, 1, 100), opt_fields: LIST_FIELDS } })).map(short) };
    },
    asana_get_task: async (a) => api('GET', `/tasks/${gid(a, 'taskGid')}`, { q: { opt_fields: TASK_FIELDS } }),
    asana_get_task_stories: (a) => page(`/tasks/${gid(a, 'taskGid')}/stories`, { limit: int(a, 'limit', 30, 1, 100), opt_fields: 'created_at,created_by.name,type,resource_subtype,text', offset: offset(a) },
      'stories', (s) => ({ gid: s.gid, at: s.created_at, by: s.created_by?.name, type: s.resource_subtype ?? s.type, text: s.text })),
    asana_create_task: async (a) => {
      const data = { workspace: gid(a, 'workspaceGid'), name: str(a, 'name', { required: true, max: 1000 }) };
      const notes = str(a, 'notes', { max: 60_000 }); if (notes) data.notes = notes;
      if (a?.projectGids !== undefined) {
        if (!Array.isArray(a.projectGids) || !a.projectGids.every((p) => typeof p === 'string' && GID.test(p))) throw new ToolError('projectGids must be a list of project gids.');
        if (a.projectGids.length) data.projects = a.projectGids;
      }
      if (a?.dueOn !== undefined && a.dueOn !== null) data.due_on = dueOn(a.dueOn);
      if (a?.assignee !== undefined && a.assignee !== null) data.assignee = assignee(a.assignee);
      const t = await api('POST', '/tasks', { q: { opt_fields: 'name,permalink_url' }, data });
      return { gid: t.gid, name: t.name, link: t.permalink_url };
    },
    asana_update_task: async (a) => {
      const taskGid = gid(a, 'taskGid');
      const data = {};
      const name = str(a, 'name', { max: 1000 }); if (name !== undefined) data.name = name;
      if (a?.notes !== undefined) data.notes = str(a, 'notes', { max: 60_000, empty: true }) ?? '';
      if (a?.completed !== undefined) data.completed = bool(a, 'completed');
      if (a?.dueOn !== undefined) data.due_on = dueOn(a.dueOn);
      if (a?.assignee !== undefined) data.assignee = assignee(a.assignee);
      if (!Object.keys(data).length) throw new ToolError('Give at least one of name, notes, completed, dueOn, assignee. Nothing was changed.');
      const before = await api('GET', `/tasks/${taskGid}`, { q: { opt_fields: 'name,notes,completed,due_on,assignee.gid,assignee.name' } });
      const back = { name: before.name, notes: before.notes, completed: before.completed, dueOn: before.due_on ?? null, assignee: before.assignee?.gid ?? null };
      const keyOf = { name: 'name', notes: 'notes', completed: 'completed', due_on: 'dueOn', assignee: 'assignee' };
      const prior = Object.fromEntries(Object.keys(data).map((k) => [keyOf[k], back[keyOf[k]]]));
      const after = await api('PUT', `/tasks/${taskGid}`, { q: { opt_fields: 'name,notes,completed,due_on,assignee.gid,assignee.name,permalink_url' }, data });
      return { taskGid, prior, updated: { name: after.name, notes: after.notes, completed: after.completed, dueOn: after.due_on ?? null, assignee: after.assignee?.gid ?? null, assigneeName: after.assignee?.name ?? null, link: after.permalink_url } };
    },
    asana_add_comment: async (a) => {
      const taskGid = gid(a, 'taskGid');
      const text = str(a, 'text', { required: true, max: 60_000 });
      const s = await api('POST', `/tasks/${taskGid}/stories`, { q: { opt_fields: 'created_at,text' }, data: { text } });
      return { taskGid, storyGid: s.gid, created_at: s.created_at };
    },
  };
  const call = async (name, args) => {
    const fn = handlers[name];
    if (!fn) throw new ToolError(`No such tool: ${name}.`);
    return fn(args && typeof args === 'object' ? args : {});
  };
  return { tools: TOOLS, call, redact };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  const pat = env.SB_ASANA_PAT_FILE ? () => readPat(env.SB_ASANA_PAT_FILE, { envStyle: false }) : () => readPat(env.SB_ASANA_ENV || ENV_FILE, { envStyle: true });
  const asana = createAsana({ pat, apiBase: loopbackBase(env.SB_ASANA_API_BASE, 'SB_ASANA_API_BASE') });
  serve({ name: 'asana', tools: asana.tools, call: asana.call, redact: asana.redact });
}
