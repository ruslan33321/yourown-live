import type { VersionedStateAuthority } from '../shared/cast-command';
import type { ChannelLibraryOperation, LibraryOperationResult, LibrarySyncSnapshot } from '../shared/types';

export async function applyAuthoritativeLibraryOperation(
  authority: VersionedStateAuthority,
  op: ChannelLibraryOperation,
  publish: (snapshot: LibrarySyncSnapshot) => void,
  persistLatest: (changed: boolean) => Promise<boolean>
): Promise<LibraryOperationResult> {
  const previousRevision = authority.getLibrarySnapshot().libraryRevision;
  const result = authority.applyLibraryOperation(op);
  if (!result.ok) return result;
  const changed = result.snapshot.libraryRevision > previousRevision;
  if (changed) publish(result.snapshot);

  // 重放只尝试保存当前权威状态，避免用旧操作快照覆盖最新编辑。
  const persisted = await persistLatest(changed).catch(() => false);
  return { ...result, persisted };
}
