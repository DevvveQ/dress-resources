import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const defaultRepository = () => process.env.GITHUB_REPOSITORY ?? 'DevvveQ/dress-resources';

export async function readAsset(url, limit, missingOk = false) {
  const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
  if (missingOk && res.status === 404) return null;
  if (!res.ok || !res.body) throw new Error(`目录来源下载失败（HTTP ${res.status}）`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error('目录来源超出允许的长度');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readResourceFeed(tools, repo = defaultRepository()) {
  const network = join(resolve(tools), 'packages/network/src');
  const { FEED_ASSET, RESOURCE_FEED_TAG, verifyReleaseIndex } =
    await import(pathToFileURL(join(network, 'release_metadata.mjs')).href);
  const url = `https://github.com/${repo}/releases/download/${RESOURCE_FEED_TAG}/${FEED_ASSET}`;
  const bytes = await readAsset(url, 8 * 1024 ** 2, true);
  if (!bytes) return null;
  const publicKeys = JSON.parse(await readFile(join(network, 'release_keys.json'), 'utf8'));
  const index = verifyReleaseIndex(JSON.parse(bytes), repo, publicKeys);
  if (index.kind !== 'resource-release-index') throw new Error('资源更新索引类型不匹配');
  return index;
}
