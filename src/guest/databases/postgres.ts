// PostgreSQL from EnterpriseDB's Windows binaries (without pgAdmin).
import fs from 'node:fs';
import path from 'node:path';
import type { DatabasePlan } from '../../core/types.js';
import { downloader, fetchJson } from '../../shared/download/index.js';
import { execAsync } from '../runtime/process.js';
import { exists } from '../runtime/fs.js';
import { log } from '../runtime/log.js';
import { logsDir } from '../runtime/paths.js';
import { resolveCached } from '../toolchains/version-cache.js';
import { tool, type ToolEnv } from '../toolchains/tool-env.js';
import { portOpen, waitForPort } from '../runtime/ports.js';
import { startOutside } from '../hygiene/outside.js';
import { clearStaleLocks, createOnce, dataFor } from './server.js';
import { DatabaseServer } from './database-server.js';

interface PgVersion {
  major: string;
  latestMinor: string;
  supported: boolean;
  current: boolean;
}

/** The data folder of a PostgreSQL major version (one cluster per major). */
function postgresData(version: string): string {
  return dataFor('postgres-' + version.split('.')[0]);
}

export class PostgresServer extends DatabaseServer {
  readonly id = 'postgres';

  async start(env: ToolEnv, plan: DatabasePlan): Promise<void> {
    const exact = await resolveCached('postgres:' + plan.version, async () => {
      const versions = (await fetchJson<PgVersion[]>('https://www.postgresql.org/versions.json')).filter(
        (v) => v.supported,
      );
      const hit =
        plan.version === 'latest'
          ? (versions.find((v) => v.current) ?? versions[versions.length - 1])
          : versions.find((v) => v.major === plan.version.split('.')[0]);
      return hit
        ? hit.major + '.' + hit.latestMinor
        : Promise.reject(new Error('No supported PostgreSQL ' + plan.version));
    });
    const home = tool('postgres', exact);
    const bin = path.join(home, 'bin');
    if (!exists(path.join(bin, 'pg_ctl.exe'))) {
      log('Downloading PostgreSQL ' + exact + ' (~330 MB once) ...');
      // EDB publishes no checksums; the download is HTTPS from EnterpriseDB, PostgreSQL's official Windows packager.
      await downloader.archive(
        'https://get.enterprisedb.com/postgresql/postgresql-' + exact + '-1-windows-x64-binaries.zip',
        home,
        {
          locate: 'pg_ctl.exe',
          up: 1,
          fileName: 'postgresql-' + exact + '.zip',
          members: ['pgsql/bin', 'pgsql/lib', 'pgsql/share', 'pgsql/include'],
        },
      );
    }
    const data = postgresData(exact);
    await createOnce(data, 'PG_VERSION', async () => {
      log('Creating the PostgreSQL database (first start) ...');
      await execAsync(
        path.join(bin, 'initdb.exe'),
        ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
        { stdio: 'ignore' },
      );
    });
    if (await portOpen(plan.port))
      throw new Error('port ' + plan.port + ' is already in use (change databases.postgres.port)');
    await clearStaleLocks(data, ['postmaster.pid'], plan.port);
    // postgres.exe refuses to run as an administrator (the sandbox user is one); pg_ctl drops the rights first.
    const pgArgs = [
      'start',
      '-D',
      data,
      '-w',
      '-t',
      '60',
      '-l',
      path.join(logsDir, 'postgres.log'),
      '-o',
      '-p ' + plan.port + ' -c listen_addresses=localhost',
    ];
    // Outside every session's job, so it keeps serving the other sessions when the one that started it ends.
    if (await startOutside(path.join(bin, 'pg_ctl.exe'), pgArgs, path.join(logsDir, 'postgres-start.log'), bin)) {
      if (!(await waitForPort(plan.port, 60)))
        throw new Error(
          'postgres did not start listening on port ' +
            plan.port +
            '; see ' +
            path.join(logsDir, 'postgres.log') +
            ' and ' +
            path.join(logsDir, 'postgres-start.log'),
        );
    } else await execAsync(path.join(bin, 'pg_ctl.exe'), pgArgs, { stdio: 'ignore' });
    Object.assign(env.vars, { PGHOST: 'localhost', PGPORT: String(plan.port), PGUSER: 'postgres' });
    env.prepend.push(bin);
    env.summary.push(
      'postgres ' +
        exact +
        ': localhost:' +
        plan.port +
        ', user postgres, no password (postgres://postgres@localhost:' +
        plan.port +
        '/postgres)',
    );
  }

  /** Every installed version's cluster shuts down cleanly through pg_ctl first. */
  override async stop(plan: DatabasePlan): Promise<void> {
    if (exists(tool('postgres'))) {
      for (const version of fs.readdirSync(tool('postgres'))) {
        const data = postgresData(version);
        const pgCtl = path.join(tool('postgres', version), 'bin', 'pg_ctl.exe');
        if (exists(path.join(data, 'postmaster.pid')) && exists(pgCtl))
          await execAsync(pgCtl, ['stop', '-D', data, '-m', 'fast', '-w'], { stdio: 'ignore' });
      }
    }
    await super.stop(plan);
  }
}
