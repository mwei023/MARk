import { ApprovalRequest } from '../core/incident';

interface ProposedFile {
  path: string;
  content: string;
  expectedSha: string;
}

interface PullRequestProposal {
  owner: string;
  repository: string;
  baseBranch: string;
  baseSha: string;
  title: string;
  body: string;
  files: ProposedFile[];
}

interface GitHubResponse {
  status: number;
  body: any;
}

async function githubRequest(path: string, method = 'GET', body?: Record<string, unknown>): Promise<GitHubResponse> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is required to create a pull request');
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof data.message === 'string' ? data.message.slice(0, 240) : 'GitHub API request failed';
    throw new Error(`GitHub API ${response.status}: ${message}`);
  }
  return { status: response.status, body: data };
}

async function githubRequestAllowNotFound(path: string): Promise<GitHubResponse | null> {
  try {
    return await githubRequest(path);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('GitHub API 404:')) return null;
    throw error;
  }
}

function pathInRepo(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function isValidBranchName(value: string): boolean {
  return value.length > 0 && value.length <= 240 && /^[A-Za-z0-9._/-]+$/.test(value) &&
    !value.startsWith('/') && !value.endsWith('/') && !value.includes('//') &&
    value.split('/').every(part => part !== '.' && part !== '..' && !part.startsWith('.'));
}

function containsSecretMaterial(value: string): boolean {
  return /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+[A-Za-z0-9._~+/-]{24,}/i.test(value);
}

async function readFile(owner: string, repository: string, filePath: string, ref: string): Promise<{ sha: string; content: string }> {
  const query = new URLSearchParams({ ref });
  const result = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/contents/${pathInRepo(filePath)}?${query}`);
  if (Array.isArray(result.body) || result.body.type !== 'file' || result.body.encoding !== 'base64' || typeof result.body.content !== 'string') {
    throw new Error(`GitHub did not return a regular text file for ${filePath}`);
  }
  const content = Buffer.from(result.body.content.replace(/\s/g, ''), 'base64').toString('utf8');
  if (Buffer.byteLength(content) > 200_000) throw new Error(`File is too large to review safely: ${filePath}`);
  return { sha: result.body.sha, content };
}

function parseProposal(request: ApprovalRequest): PullRequestProposal {
  const value = request.payload as unknown as PullRequestProposal;
  if (!value || !/^[A-Za-z0-9_.-]+$/.test(value.owner) || !/^[A-Za-z0-9_.-]+$/.test(value.repository) ||
      !isValidBranchName(value.baseBranch) || !/^[a-f0-9]{40}$/i.test(value.baseSha) ||
      !Array.isArray(value.files) || value.files.length < 1 || value.files.length > 5) {
    throw new Error('Stored pull request proposal is invalid');
  }
  for (const file of value.files) {
    if (!/^[A-Za-z0-9._/-]+$/.test(file.path) || file.path.startsWith('/') || file.path.split('/').some(part => !part || part === '.' || part === '..') ||
        file.path.split('/').includes('.git') || /^\.env(?:\.|$)/i.test(file.path) || !/^[a-f0-9]{40}$/i.test(file.expectedSha) ||
        typeof file.content !== 'string' || Buffer.byteLength(file.content) > 200_000) {
      throw new Error('Stored pull request proposal contains an invalid file');
    }
  }
  return value;
}

/** Push only the exact files in an approved proposal to its isolated repair branch. */
export async function ensureRepairBranch(request: ApprovalRequest): Promise<{ branch: string; commitSha: string }> {
  const proposal = parseProposal(request);
  const repoPath = `/repos/${encodeURIComponent(proposal.owner)}/${encodeURIComponent(proposal.repository)}`;

  const ref = await githubRequest(`${repoPath}/git/ref/heads/${encodeURIComponent(proposal.baseBranch)}`);
  if (ref.body.object?.sha !== proposal.baseSha) throw new Error('The base branch changed after review. Create a new proposal against the latest commit.');
  const baseCommitSha = ref.body.object.sha as string;
  const branch = `mark-fix-${request.id}`;
  const existingRef = await githubRequestAllowNotFound(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`);
  if (existingRef) return { branch, commitSha: String(existingRef.body.object?.sha ?? '') };
  if (!existingRef) {
    const baseCommit = await githubRequest(`${repoPath}/git/commits/${baseCommitSha}`);
    const treeEntries: Array<{ path: string; mode: string; type: string; sha: string }> = [];
    for (const file of proposal.files) {
      const current = await readFile(proposal.owner, proposal.repository, file.path, proposal.baseSha);
      if (current.sha !== file.expectedSha) throw new Error(`File changed after review: ${file.path}`);
      const blob = await githubRequest(`${repoPath}/git/blobs`, 'POST', { content: file.content, encoding: 'utf-8' });
      treeEntries.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.body.sha });
    }

    const tree = await githubRequest(`${repoPath}/git/trees`, 'POST', { base_tree: baseCommit.body.tree.sha, tree: treeEntries });
    const commit = await githubRequest(`${repoPath}/git/commits`, 'POST', {
      message: `[MARK] ${request.action}`.slice(0, 120), tree: tree.body.sha, parents: [baseCommitSha],
    });
    try {
      await githubRequest(`${repoPath}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: commit.body.sha });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('GitHub API 422:')) throw error;
      if (!await githubRequestAllowNotFound(`${repoPath}/git/ref/heads/${encodeURIComponent(branch)}`)) throw error;
    }
    return { branch, commitSha: String(commit.body.sha) };
  }
  throw new Error('Could not create the repair branch');
}

/** Create a draft PR after a human approval or successful CI for the repair branch. */
export async function createDraftPullRequest(request: ApprovalRequest, validatedCommitSha?: string): Promise<{ number: number; url: string; branch: string; base: string }> {
  const proposal = parseProposal(request);
  const repoPath = `/repos/${encodeURIComponent(proposal.owner)}/${encodeURIComponent(proposal.repository)}`;
  const { branch, commitSha } = await ensureRepairBranch(request);
  if (validatedCommitSha && commitSha !== validatedCommitSha) throw new Error('Repair branch changed after CI validation; refusing to open a draft PR.');
  const existingPulls = await githubRequest(`${repoPath}/pulls?state=all&head=${encodeURIComponent(`${proposal.owner}:${branch}`)}&base=${encodeURIComponent(proposal.baseBranch)}`);
  const existingPull = Array.isArray(existingPulls.body) ? existingPulls.body[0] : undefined;
  if (existingPull) return { number: existingPull.number, url: existingPull.html_url, branch, base: proposal.baseBranch };

  const pull = await githubRequest(`${repoPath}/pulls`, 'POST', {
    title: `[MARK] ${request.action}`.slice(0, 250),
    head: branch,
    base: proposal.baseBranch,
    body: `${request.reason}\n\nIncident: ${request.incidentId}\n\nThis draft pull request was created after ${validatedCommitSha ? 'the repair branch passed GitHub Actions' : 'an explicit MARK approval'}. Review the changes before merging.`,
    draft: true,
  });
  return { number: pull.body.number, url: pull.body.html_url, branch, base: proposal.baseBranch };
}

/** Capture current file versions and base branch SHA before a proposal is approved. */
export async function preparePullRequestProposal(input: {
  owner: string;
  repository: string;
  baseBranch: string;
  title: string;
  body: string;
  files: Array<{ path: string; content: string }>;
}): Promise<{ payload: PullRequestProposal; before: Array<{ path: string; content: string }> }> {
  if (!/^[A-Za-z0-9_.-]+$/.test(input.owner) || !/^[A-Za-z0-9_.-]+$/.test(input.repository) || !isValidBranchName(input.baseBranch)) {
    throw new Error('Invalid repository or base branch');
  }
  if (!Array.isArray(input.files) || input.files.length < 1 || input.files.length > 5) throw new Error('A proposal must update between 1 and 5 existing files');
  const ref = await githubRequest(`/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}/git/ref/heads/${encodeURIComponent(input.baseBranch)}`);
  const baseSha = ref.body.object?.sha;
  if (typeof baseSha !== 'string' || !/^[a-f0-9]{40}$/i.test(baseSha)) throw new Error('Could not resolve the base branch commit');

  const seen = new Set<string>();
  const files: ProposedFile[] = [];
  const before: Array<{ path: string; content: string }> = [];
  let totalBytes = 0;
  for (const file of input.files) {
    if (!file || typeof file.path !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(file.path) || file.path.startsWith('/') ||
        file.path.split('/').some(part => !part || part === '.' || part === '..') || file.path.split('/').includes('.git') ||
        /^\.env(?:\.|$)/i.test(file.path) || /(?:^|\/)(?:id_rsa|id_ed25519|[^/]+\.(?:pem|key))$/i.test(file.path) ||
        typeof file.content !== 'string' || Buffer.byteLength(file.content) > 200_000) {
      throw new Error('Proposal contains an unsafe path or invalid file content');
    }
    if (seen.has(file.path)) throw new Error(`Proposal contains a duplicate path: ${file.path}`);
    seen.add(file.path);
    totalBytes += Buffer.byteLength(file.content);
    if (totalBytes > 500_000) throw new Error('Proposal exceeds the 500 KB total content limit');
    if (containsSecretMaterial(file.content)) {
      throw new Error(`Proposal appears to contain secret material: ${file.path}`);
    }
    const current = await readFile(input.owner, input.repository, file.path, baseSha);
    if (containsSecretMaterial(current.content)) throw new Error(`Base file contains secret material and cannot be displayed for review: ${file.path}`);
    if (current.content === file.content) throw new Error(`Proposed content does not change ${file.path}`);
    files.push({ path: file.path, content: file.content, expectedSha: current.sha });
    before.push({ path: file.path, content: current.content });
  }

  return {
    payload: {
      owner: input.owner,
      repository: input.repository,
      baseBranch: input.baseBranch,
      baseSha,
      title: input.title.slice(0, 200),
      body: input.body.slice(0, 4000),
      files,
    },
    before,
  };
}

/** Build the narrowly scoped CI patch for the verified missing ALSA header signature. */
export async function prepareAlsaWorkflowFix(owner: string, repository: string, baseBranch: string): Promise<PullRequestProposal | null> {
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repository) || !isValidBranchName(baseBranch)) return null;
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
  const ref = await githubRequestAllowNotFound(`${repoPath}/git/ref/heads/${encodeURIComponent(baseBranch)}`);
  const baseSha = ref?.body.object?.sha;
  if (typeof baseSha !== 'string' || !/^[a-f0-9]{40}$/i.test(baseSha)) return null;

  const workflowPath = '.github/workflows/ci.yml';
  let current: { sha: string; content: string };
  try {
    current = await readFile(owner, repository, workflowPath, baseSha);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('GitHub API 404:')) return null;
    throw error;
  }
  if (containsSecretMaterial(current.content) || !/^\s*runs-on:\s*ubuntu-[^\r\n]+/m.test(current.content) ||
      current.content.includes('libasound2-dev')) return null;

  const installStep = (indent: string): string => [
    `${indent}- name: Install ALSA headers for native dependencies`,
    `${indent}  run: |`,
    `${indent}    sudo apt-get update`,
    `${indent}    sudo apt-get install --yes libasound2-dev`,
  ].join('\n');
  const npmInstallStep = /^(\s*)-\s+run:\s*npm ci\s*$/m;
  if (!npmInstallStep.test(current.content)) return null;
  const updatedContent = current.content.replace(npmInstallStep, (line, indent: string) => `${installStep(indent)}\n${line}`);
  if (updatedContent === current.content) return null;

  return {
    owner,
    repository,
    baseBranch,
    baseSha,
    title: 'Install ALSA headers before native dependency installation',
    body: 'The CI logs show the native speaker dependency cannot compile because alsa/asoundlib.h is missing. This change installs the Ubuntu development headers before npm ci.',
    files: [{ path: workflowPath, content: updatedContent, expectedSha: current.sha }],
  };
}
