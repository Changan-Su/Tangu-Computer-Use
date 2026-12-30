// Read only Git metadata. The commits REST endpoint can include source patches.
const api = 'https://api.github.com/repos/deepseek-ai/deepseek-harness/git';
const limit = 256 * 1024;
const validId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);

async function metadata(path, signal) {
  const response = await fetch(api + path, {
    credentials: 'omit', redirect: 'error', signal,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Tangu-Computer-Use' },
  });
  if (response.status !== 200 || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error(response.status !== 200 ? `GitHub HTTP ${response.status}` : 'GitHub metadata too large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('GitHub metadata too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Invalid GitHub metadata');
  }
}

async function readTree(id, signal) {
  const data = await metadata(`/trees/${id}`, signal);
  if (data?.sha !== id || data.truncated !== false || !Array.isArray(data.tree)) {
    throw new Error('Missing, mismatched or truncated GitHub tree');
  }
  const entries = new Map();
  for (const entry of data.tree) {
    const name = entry?.path;
    if (typeof name !== 'string' || !name || name.includes('/') || entries.has(name)
        || !validId(entry.sha) || typeof entry.type !== 'string' || typeof entry.mode !== 'string') {
      throw new Error('Invalid GitHub tree entry');
    }
    entries.set(name, { id: entry.sha, type: entry.type, mode: entry.mode });
  }
  return entries;
}

export async function officialTip(pinned, paths) {
  const signal = AbortSignal.timeout(15_000);
  const ref = await metadata('/ref/heads/master', signal);
  const sha = ref?.object?.sha;
  if (ref?.ref !== 'refs/heads/master' || ref.object?.type !== 'commit' || !validId(sha)) {
    throw new Error('Invalid GitHub master ref');
  }
  if (sha === pinned) return { sha };
  const commit = await metadata(`/commits/${sha}`, signal);
  const tree = commit?.tree?.sha;
  if (commit?.sha !== sha || !validId(tree)) throw new Error('Invalid GitHub commit tree');

  // Follow only the ancestors of selected files. A shared directory is queried once.
  const directories = new Map([['', await readTree(tree, signal)]]);
  const entries = new Map();
  for (const path of paths) {
    let parent = '';
    for (const name of path.split('/')) {
      const key = parent ? `${parent}/${name}` : name;
      const entry = directories.get(parent)?.get(name);
      if (!entry) throw new Error(`Missing GitHub path ${key}`);
      entries.set(key, entry);
      if (key !== path && !directories.has(key)) {
        if (entry.type !== 'tree' || entry.mode !== '040000') throw new Error(`Expected GitHub directory ${key}`);
        directories.set(key, await readTree(entry.id, signal));
      }
      parent = key;
    }
  }
  return { sha, tree, entries };
}
