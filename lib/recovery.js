import { createHash } from "node:crypto";
import { link, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const MANAGED = /^CGPS List - Chunk [1-9]\d*$/;
const by = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function buildSnapshot(accountId, lists) {
  if (typeof accountId !== "string" || !accountId.trim()) {
    throw new Error("A snapshot must be bound to one account");
  }
  return seal(hash(accountId), lists);
}

function seal(accountFingerprint, lists) {
  if (!/^[a-f0-9]{64}$/.test(accountFingerprint) || !Array.isArray(lists)) {
    throw new Error("Invalid snapshot inventory");
  }
  const ids = new Set();
  const names = new Set();
  const canonical = lists.map(list => {
    if (!list || typeof list.name !== "string" || !MANAGED.test(list.name) ||
        typeof list.id !== "string" || !list.id || ids.has(list.id) ||
        names.has(list.name) || !Array.isArray(list.items)) {
      throw new Error("Invalid or duplicate managed list in snapshot");
    }
    ids.add(list.id);
    names.add(list.name);
    const values = new Set();
    return {
      id: list.id, name: list.name,
      items: list.items.map(item => {
        if (!item || typeof item.value !== "string" || !item.value || values.has(item.value) ||
            (item.description != null && typeof item.description !== "string")) {
          throw new Error("Invalid or duplicate domain in snapshot");
        }
        values.add(item.value);
        return { value: item.value, description: item.description ?? null };
      }).sort((a, b) => by(a.value, b.value)),
    };
  }).sort((a, b) => by(a.id, b.id));
  const data = { version: 1, accountFingerprint, lists: canonical };
  return { ...data, checksum: hash(JSON.stringify(data)) };
}

function verify(raw) {
  if (!raw || raw.version !== 1) throw new Error("Unsupported snapshot version");
  const expected = seal(raw.accountFingerprint, raw.lists);
  if (raw.checksum !== expected.checksum) throw new Error("Snapshot checksum mismatch");
  return expected;
}

export async function writeSnapshot(path, raw) {
  const snapshot = verify(raw);
  const staging = await mkdtemp(join(dirname(path), ".cgps-snapshot-"));
  const temp = join(staging, "before.json");
  try {
    const fd = await open(temp, "wx", 0o600);
    try {
      await fd.writeFile(JSON.stringify(snapshot) + "\n");
      await fd.sync();
    } finally {
      await fd.close();
    }
    // Install atomically without ever replacing a previous snapshot.
    await link(temp, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function readSnapshot(path) {
  return verify(JSON.parse(await readFile(path, "utf8")));
}

export function planRestore(beforeRaw, currentRaw) {
  const before = verify(beforeRaw);
  const current = verify(currentRaw);
  if (before.accountFingerprint !== current.accountFingerprint) {
    throw new Error("Snapshots belong to different accounts");
  }
  const oldIds = new Set(before.lists.map(list => list.id));
  const currentById = new Map(current.lists.map(list => [list.id, list]));
  const newLists = current.lists.filter(list => !oldIds.has(list.id)).map(({ name }) => name);
  const missingOrRenamed = [];
  const changes = [];
  for (const list of before.lists) {
    const observed = currentById.get(list.id);
    if (!observed || observed.name !== list.name) {
      missingOrRenamed.push(list.name);
      continue;
    }
    const wanted = new Map(list.items.map(item => [item.value, item]));
    const actual = new Map(observed.items.map(item => [item.value, item]));
    const append = list.items.filter(item => !actual.has(item.value));
    const remove = observed.items.filter(item => !wanted.has(item.value)).map(item => item.value);
    const descriptions = list.items.filter(item => actual.has(item.value) &&
      item.description !== actual.get(item.value).description);
    if (append.length || remove.length || descriptions.length) {
      changes.push({ id: list.id, name: list.name, append, remove, descriptions });
    }
  }
  return { changes, newLists, missingOrRenamed, requiresManualReview: !!(newLists.length || missingOrRenamed.length) };
}
