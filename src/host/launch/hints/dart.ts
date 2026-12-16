// Dart: a pubspec.yaml at the project root that is not a Flutter one (no `sdk: flutter` dependency) turns Dart on when
// toolchains.dart is "auto". The file is lstat-checked and size-checked before it is read (the project may be hostile).
import fs from 'node:fs';
import path from 'node:path';
import type { Toolchains } from '../../../core/types.js';
import type { ToolchainHints } from './hint.js';

const MAX_BYTES = 256 * 1024;
const FLUTTER = /^\s+sdk:\s*flutter\s*$/m;

export function dartHints(root: string, settings: Toolchains): ToolchainHints {
  if (settings.dart.enabled !== 'auto') return {};
  const file = path.join(root, 'pubspec.yaml');
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > MAX_BYTES) return {};
  return FLUTTER.test(fs.readFileSync(file, 'utf8')) ? {} : { dart: 'pubspec.yaml' };
}
