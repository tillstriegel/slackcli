import { describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const file = new URL('../.github/workflows/pr-linked-issue.yml', import.meta.url);
const workflow = Bun.YAML.parse(readFileSync(file, 'utf8')) as {
  env: Record<string, string>;
  jobs: { check: { steps: { with: { script: string } }[] } };
};
const script = workflow.jobs.check.steps[0].with.script;
const repo = { owner: 'example', repo: 'project' };
const ready = { number: 42, state: 'OPEN', labels: { nodes: [{ name: 'ready-for-pr' }] } };
const prior = { id: 2, body: '<!-- pr-linked-issue-check -->', user: { login: 'github-actions[bot]' } };

function action(hasIssues: unknown, nodes: unknown[] = [], labels: string[] = []) {
  const core = { info: mock(), warning: mock(), setFailed: mock() };
  const get = mock(async () => ({ data: { has_issues: hasIssues } }));
  const graphql = mock(async () => ({
    repository: { pullRequest: { closingIssuesReferences: { nodes } } },
  }));
  const issues = { listComments: mock(), createComment: mock(), updateComment: mock() };
  const paginate = mock(async (): Promise<unknown[]> => []);
  const github = { rest: { repos: { get }, issues }, graphql, paginate };
  const pull_request = {
    number: 7, labels: labels.map(name => ({ name })), head: { repo: { has_issues: false } },
  };
  const context = { repo, payload: { pull_request } };
  const run = () => runInNewContext(`(async () => {\n${script}\n})()`, {
    github, context, core, process: { env: workflow.env },
  });
  return { run, core, get, graphql, issues, paginate };
}

describe('linked-issue workflow', () => {
  it('skips disabled Issues and resolves only the Actions bot comment', async () => {
    const { run, core, get, graphql, issues, paginate } = action(false);
    paginate.mockResolvedValue([
      { id: 1, body: prior.body, user: { login: 'contributor' } },
      prior,
    ]);
    await run();
    expect(get).toHaveBeenCalledWith(repo);
    expect(graphql).not.toHaveBeenCalled();
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringMatching(/issues.*disabled/i));
    expect(issues.updateComment).toHaveBeenCalledWith({
      ...repo, comment_id: prior.id, body: expect.stringMatching(/issues.*disabled/i),
    });
    expect(issues.createComment).not.toHaveBeenCalled();
  });

  it('keeps the skip verdict if the token cannot update comments', async () => {
    const { run, core, paginate, issues } = action(false);
    paginate.mockResolvedValue([prior]);
    issues.updateComment.mockRejectedValue(new Error('read only'));
    await run();
    expect(core.warning).toHaveBeenCalled();
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it('requires an open, triaged issue when Issues are enabled', async () => {
    for (const nodes of [[], [{ ...ready, state: 'CLOSED' }], [{ ...ready, labels: { nodes: [] } }]]) {
      const { run, core } = action(true, nodes);
      await run();
      expect(core.setFailed).toHaveBeenCalledTimes(1);
    }
    const { run, core, graphql } = action(true, [ready]);
    await run();
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 'false', 0])('rejects unknown has_issues (%p) even with a qualifying link', async value => {
    const { run } = action(value, [ready]);
    await expect(run()).rejects.toThrow(/has_issues/);
  });

  it('propagates repository lookup errors', async () => {
    const { run, get } = action(true, [ready]);
    get.mockRejectedValue(new Error('lookup failed'));
    await expect(run()).rejects.toThrow('lookup failed');
  });

  it('propagates linked issue lookup errors when Issues are enabled', async () => {
    const { run, graphql } = action(true);
    graphql.mockRejectedValue(new Error('query failed'));
    await expect(run()).rejects.toThrow('query failed');
  });

  it('honours the skip label before either lookup', async () => {
    const { run, core, get, graphql } = action(true, [], ['no-issue-needed']);
    await run();
    expect(get).not.toHaveBeenCalled();
    expect(graphql).not.toHaveBeenCalled();
    expect(core.setFailed).not.toHaveBeenCalled();
  });
});
