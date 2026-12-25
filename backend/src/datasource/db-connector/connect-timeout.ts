// Connect timeout shared by the network connectors. The admin form has a
// "连接超时(秒)" field (`timeout`, seconds) that was never applied to the
// driver pools: an unreachable host hung the connection test for the full
// OS TCP timeout (~75 s) and a chat question twice that (M-Schema sampling +
// execution). Missing/garbage values fall back to 30 s, clamped to [1, 300].
import type { ConnectionConfig } from './db-connector.interface';

export const DEFAULT_CONNECT_TIMEOUT_SEC = 30;

export function connectTimeoutMs(cfg: ConnectionConfig): number {
  const raw = cfg.timeout;
  const sec = typeof raw === 'string' ? Number(raw) : raw;
  const n =
    typeof sec === 'number' && Number.isFinite(sec) && sec > 0
      ? Math.min(Math.max(sec, 1), 300)
      : DEFAULT_CONNECT_TIMEOUT_SEC;
  return Math.round(n * 1000);
}
