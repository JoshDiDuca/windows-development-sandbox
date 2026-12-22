import { validSize, type ServerMessage } from '../../../src/shared/web/index';

/** A status message from the server, or null for anything that is not one. */
export function parseServerMessage(text: string): ServerMessage | null {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    switch (value.t) {
      case 'ready':
        return { t: 'ready', ...(value.readOnly === true ? { readOnly: true } : {}) };
      case 'restarting':
      case 'replayed':
        return { t: value.t };
      case 'size': {
        const size =
          typeof value.cols === 'number' && typeof value.rows === 'number' ? validSize(value.cols, value.rows) : null;
        return size ? { t: 'size', ...size } : null;
      }
      case 'console':
        return value.kind === 'conpty' || value.kind === 'windows' ? { t: 'console', kind: value.kind } : null;
      case 'exit':
        return typeof value.code === 'number' ? { t: 'exit', code: value.code } : null;
      case 'error':
        return typeof value.message === 'string' ? { t: 'error', message: value.message.slice(0, 500) } : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}
