// Where the build disk lives on this PC: one folder under the storage root that holds nothing but the image. This
// folder is read-write mapped into the sandbox, so everything in it is written by the sandbox (hostile).
import path from 'node:path';
import { BUILD_DISK_FILE } from '../../../shared/paths/index.js';

export interface BuildDiskPaths {
  /** The folder mapped at C:\AgentBuildDisk. */
  readonly folder: string;
  /** The image the sandbox makes in it. This PC never opens it. */
  readonly image: string;
}

export function buildDiskPaths(storageRoot: string): BuildDiskPaths {
  const folder = path.join(storageRoot, 'build-disk');
  return { folder, image: path.join(folder, BUILD_DISK_FILE) };
}
