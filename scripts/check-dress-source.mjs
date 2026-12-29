import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isMinimumWeqVersion } from './min-weq-version.mjs';
import { defaultRepository, readResourceFeed } from './resource-feed.mjs';
import { computeSourceBlobVersion } from './stage-dress-index.mjs';

const kinds = ['bubble', 'font', 'widget'];
const fullSha = /^[a-f0-9]{40}$/;
const hexKeyPattern = /^[a-fA-F0-9]{64}$/;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function deriveDressKeyId(hexKey) {
  if (!hexKeyPattern.test(hexKey ?? ''))
    throw new Error('需要 WEQ_DRESS_ENCRYPTION_KEY 中的 32 字节十六进制密钥');
  return sha256(Buffer.from(hexKey, 'hex')).slice(0, 32);
}

export function evaluateDressSource({ priorDescriptor, keyId, minWeqVersion, blobIds, skipUnchanged }) {
  const priorPack = priorDescriptor?.packs?.find((pack) => pack.id === 'dress');
  const effectiveMinVersion = minWeqVersion || priorPack?.minWeqVersion;
  if (!isMinimumWeqVersion(effectiveMinVersion))
    throw new Error('线上装扮索引缺少有效的最低 WeQ 版本');
  const priorKeyId = priorPack?.components?.find((component) => component.type === 'dress')?.manifest?.keyId;
  const priorBlobVersion = priorDescriptor?.sourceBlobVersion;
  const candidateBlobVersion =
    keyId && blobIds ? computeSourceBlobVersion(keyId, effectiveMinVersion, blobIds) : null;
  const unchanged = Boolean(
    skipUnchanged &&
      candidateBlobVersion &&
      priorBlobVersion &&
      priorKeyId &&
      candidateBlobVersion === priorBlobVersion &&
      keyId === priorKeyId,
  );
  return {
    needsUpdate: !unchanged,
    minWeqVersion: effectiveMinVersion,
    sourceBlobVersion: candidateBlobVersion,
  };
}

async function fetchGitHubJson(url, token, sourceRepo, fetchImpl = fetch) {
  if (!token) throw new Error(`缺少读取私有仓 ${sourceRepo} 的凭据（请配置 GitHub App 凭据或 NT_HELPER_TOKEN）`);
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(30_000),
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'weq-dress-resources',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (res.status === 401 || res.status === 403)
    throw new Error(`读取私有仓 ${sourceRepo} 失败（HTTP ${res.status}），请检查 GitHub App 凭据或 NT_HELPER_TOKEN 是否有效或已过期`);
  if (!res.ok) throw new Error(`读取私有仓 ${sourceRepo} 失败（HTTP ${res.status}）`);
  return res.json();
}

export async function fetchLatestDressSource({
  sourceRepo,
  ref = 'main',
  token,
  fetchBlobs = false,
  fetchImpl = fetch,
}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(sourceRepo ?? ''))
    throw new Error('装扮私有源仓库名称无效');
  let commitSha;
  if (fullSha.test(ref)) {
    commitSha = ref;
  } else {
    const commits = await fetchGitHubJson(
      `https://api.github.com/repos/${sourceRepo}/commits?sha=${encodeURIComponent(ref)}&path=resources/dress&per_page=1`,
      token,
      sourceRepo,
      fetchImpl,
    );
    commitSha = Array.isArray(commits) ? commits[0]?.sha : undefined;
    if (!fullSha.test(commitSha ?? ''))
      throw new Error(`未在 ${sourceRepo}@${ref} 找到 resources/dress 的提交`);
  }
  if (!fetchBlobs) return { commitSha, blobIds: null };
  const entries = await fetchGitHubJson(
    `https://api.github.com/repos/${sourceRepo}/contents/resources/dress?ref=${commitSha}`,
    token,
    sourceRepo,
    fetchImpl,
  );
  if (!Array.isArray(entries)) throw new Error('私有仓 resources/dress 目录响应格式无效');
  const blobIds = kinds.map((kind) => {
    const name = `${kind}_resources`;
    const entry = entries.find((item) => item?.name === name);
    if (!entry || entry.type !== 'file' || !fullSha.test(entry.sha ?? ''))
      throw new Error(`私有仓缺少有效的装扮文件：${name}`);
    return [kind, entry.sha];
  });
  return { commitSha, blobIds };
}

async function readPriorDressDescriptor(tools, repo) {
  const index = await readResourceFeed(tools, repo);
  const entry = index?.releases.find((release) => release.track === 'dress' && !release.prerelease);
  const raw = entry?.catalogs?.['enhancement-dress-v2.json'];
  return raw ? JSON.parse(raw) : null;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'source-repo': { type: 'string' },
      ref: { type: 'string' },
      tools: { type: 'string' },
      'min-weq-version': { type: 'string' },
      'skip-unchanged': { type: 'boolean', default: false },
      'github-output': { type: 'string' },
    },
  });
  const repo = defaultRepository();
  const owner = repo.split('/')[0] || 'DevvveQ';
  const sourceRepo = values['source-repo'] || `${owner}/nt_helper`;
  const rawRef = values.ref?.trim() ?? '';
  if (rawRef && !fullSha.test(rawRef) && !/^[\w./-]+$/.test(rawRef))
    throw new Error('装扮来源 ref 格式无效');
  const skipUnchanged = Boolean(values['skip-unchanged']);
  const explicitMinVersion = values['min-weq-version']?.trim() || undefined;
  if (explicitMinVersion && !isMinimumWeqVersion(explicitMinVersion))
    throw new Error('最低 WeQ 版本格式无效');
  const outputPath = values['github-output'] || process.env.GITHUB_OUTPUT;

  let result;
  if (!skipUnchanged && fullSha.test(rawRef) && explicitMinVersion) {
    result = { needsUpdate: true, commitSha: rawRef, minWeqVersion: explicitMinVersion };
  } else {
    const needsPrior = skipUnchanged || !explicitMinVersion;
    if (needsPrior && !values.tools)
      throw new Error('读取线上装扮签名索引需要指定 --tools <WeQ 工具目录>');
    const priorDescriptor = needsPrior ? await readPriorDressDescriptor(values.tools, repo) : null;
    const keyId = skipUnchanged ? deriveDressKeyId(process.env.WEQ_DRESS_ENCRYPTION_KEY) : null;
    const { commitSha, blobIds } = await fetchLatestDressSource({
      sourceRepo,
      ref: rawRef || 'main',
      token: process.env.NT_HELPER_TOKEN,
      fetchBlobs: skipUnchanged,
    });
    const decision = evaluateDressSource({
      priorDescriptor,
      keyId,
      minWeqVersion: explicitMinVersion,
      blobIds,
      skipUnchanged,
    });
    result = { needsUpdate: decision.needsUpdate, commitSha, minWeqVersion: decision.minWeqVersion };
  }

  if (outputPath) {
    await appendFile(
      outputPath,
      [
        `needs_update=${result.needsUpdate ? 'true' : 'false'}`,
        `commit_sha=${result.commitSha}`,
        `min_weq_version=${result.minWeqVersion}`,
      ].join('\n') + '\n',
    );
  }
  console.log(
    result.needsUpdate
      ? `装扮快照需要打包（commit ${result.commitSha.slice(0, 7)}，最低 WeQ ${result.minWeqVersion}）`
      : `装扮快照无变化，跳过打包（commit ${result.commitSha.slice(0, 7)}）`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
