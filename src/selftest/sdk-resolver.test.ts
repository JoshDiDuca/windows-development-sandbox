// The SDK resolver Visual Studio's MSBuild.exe gets (sandbox/csharp/SdkChoice.cs, SandboxSdkResolver.cs): which
// installed .NET SDK is chosen under global.json (version, rollForward, prerelease), and the manifest folder that
// loads it. The real C# runs through SdkChoiceTool.exe on a fake dotnet root; the manifest code on a fake VS folder.
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM } from '../shared/system.js';
import { applyVsDotnet, manifestText, RESOLVER_FOLDER } from '../guest/toolchains/native/vs-dotnet.js';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

export const sdkResolverSuite: Suite = {
  name: 'sdk-resolver',
  title: "Visual Studio's MSBuild SDK resolver: the SDK choice under global.json, and its manifest folder",
  live: true,
  covers: ['sandbox/csharp/SdkChoice.cs', 'sandbox/csharp/SdkChoiceTool.cs', 'sandbox/csharp/SandboxSdkResolver.cs'],
  run: async (t) => {
    t.section('the SDK choice (the real C#, on a fake dotnet root)');
    const bin = t.dir('bin');
    const tool = path.join(bin, 'SdkChoiceTool.exe');
    const csharp = path.join(t.packageRoot, 'sandbox', 'csharp');
    const built = await runProcess(SYSTEM.csc(), [
      '/nologo',
      '/optimize',
      '/out:' + tool,
      '/r:System.Web.Extensions.dll',
      path.join(csharp, 'SdkChoice.cs'),
      path.join(csharp, 'SdkChoiceTool.cs'),
    ]);
    t.check(built.status === 0, 'SdkChoice.cs compiles', built.out + built.err);
    if (built.status !== 0) return;

    const root = t.dir('dotnet');
    const sdk = (version: string, minimum?: string): void => {
      const dir = path.join(root, 'sdk', version);
      fs.mkdirSync(path.join(dir, 'Sdks'), { recursive: true });
      if (minimum) fs.writeFileSync(path.join(dir, 'minimumMSBuildVersion'), minimum + '\n');
    };
    sdk('8.0.404', '17.8.0');
    sdk('9.0.100', '17.12.0');
    sdk('9.0.321', '17.12.0');
    sdk('9.0.400-preview.1', '17.12.0');
    sdk('10.0.401', '18.0.0');
    const project = t.dir('project', 'src', 'app');
    const pin = (json: string | null, where = path.dirname(path.dirname(project))): void => {
      const file = path.join(where, 'global.json');
      if (json === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, json);
    };
    const choose = async (msbuild = '17.14.60'): Promise<string> => {
      const r = await runProcess(tool, [root, project, msbuild]);
      return (r.out + r.err).trim();
    };
    const pinned = (version: string, rollForward?: string, extra = ''): string =>
      '{"sdk":{"version":"' +
      version +
      '"' +
      (rollForward ? ',"rollForward":"' + rollForward + '"' : '') +
      extra +
      '}}';

    t.equal(
      await choose(),
      'OK 9.0.321',
      'no global.json: the newest SDK this MSBuild can run, no preview, not the 18.0 one',
    );
    pin(pinned('9.0.100'));
    t.equal(await choose(), 'OK 9.0.100', 'a pin without rollForward is latestPatch: the same feature band only');
    pin(pinned('9.0.100', 'latestFeature'));
    t.equal(await choose(), 'OK 9.0.321', 'latestFeature reaches the higher feature band');
    pin(pinned('9.0.100', 'disable'));
    t.equal(await choose(), 'OK 9.0.100', 'disable takes exactly that version');
    pin(pinned('9.0.101', 'disable'));
    t.check(
      (await choose()).startsWith('FAIL') && (await choose()).includes('not installed'),
      'disable on a missing version fails: not installed',
    );
    pin(pinned('8.0.100'));
    t.check((await choose()).includes('not installed'), 'latestPatch does not jump to another feature band');
    pin(pinned('8.0.100', 'feature'));
    t.equal(await choose(), 'OK 8.0.404', 'feature rolls to the next feature band');
    pin(pinned('9.0.100', 'latestMajor'));
    t.equal(await choose(), 'OK 9.0.321', 'latestMajor still skips an SDK this MSBuild cannot run');
    pin(pinned('9.0.400-preview.1'));
    t.equal(await choose(), 'OK 9.0.400-preview.1', 'a pinned preview allows prereleases');
    pin(pinned('9.0.300', 'latestFeature', ',"allowPrerelease":false'));
    t.equal(await choose(), 'OK 9.0.321', 'allowPrerelease false leaves the preview out');
    pin(pinned('10.0.401'));
    const tooNew = await choose();
    t.check(
      tooNew.startsWith('FAIL') && tooNew.includes('needs MSBuild 18.0') && tooNew.includes('MSBuild 17.14'),
      'a pin to an SDK that needs a newer MSBuild says so',
      tooNew,
    );
    t.equal(await choose('18.1.0'), 'OK 10.0.401', 'the same pin works for an MSBuild that is new enough');
    pin('{"sdk":{"version":"9.0.100","rollForward":"disable"}}' + ' '.repeat(70 * 1024));
    t.equal(await choose(), 'OK 9.0.321', 'a global.json over 64 KB is ignored');
    pin(null);
    pin('{"sdk":{"version":"9.0.100","rollForward":"disable"}}', path.dirname(project));
    t.equal(await choose(), 'OK 9.0.100', 'a global.json in a parent folder is found');
    pin(null, path.dirname(project));

    const other = t.dir('dotnet-previews');
    for (const v of ['10.0.100-preview.1', '10.0.100'])
      fs.mkdirSync(path.join(other, 'sdk', v, 'Sdks'), { recursive: true });
    pin('{"sdk":{"allowPrerelease":true}}');
    const ranked = await runProcess(tool, [other, project, '18.0.0']);
    t.equal(ranked.out.trim(), 'OK 10.0.100', 'a release ranks above its own preview');
    pin(null);
    const empty = await runProcess(tool, [t.dir('dotnet-empty'), project, '17.14.0']);
    t.check(empty.out.includes('no .NET SDK is installed'), 'an empty dotnet root says so');

    t.section('an SDK name stays inside the SDK folder');
    const nameOf = async (n: string): Promise<string> =>
      (await runProcess(tool, ['path', root, '9.0.321', n])).out.trim();
    t.check(
      (await nameOf('Microsoft.NET.Sdk')).endsWith('\\9.0.321\\Sdks\\Microsoft.NET.Sdk\\Sdk'),
      'a plain name maps to its Sdk folder',
    );
    for (const bad of ['..\\..\\x', 'a/b', 'C:x', 'Microsoft.NET.Sdk..\\y'])
      t.equal(await nameOf(bad), 'NONE', 'refused: ' + bad);

    t.section('the manifest folder in Visual Studio');
    t.check(
      manifestText('C:\\a&b\\x.dll').includes('<Path>C:\\a&amp;b\\x.dll</Path>'),
      'the dll path is XML-escaped (an & stays valid)',
    );
    const vs = t.dir('vs');
    const bin2 = path.join(vs, 'MSBuild', 'Current', 'Bin');
    fs.mkdirSync(path.join(bin2, 'SdkResolvers', RESOLVER_FOLDER), { recursive: true });
    fs.writeFileSync(path.join(bin2, 'SdkResolvers', RESOLVER_FOLDER, RESOLVER_FOLDER + '.xml'), manifestText('x'));
    fs.writeFileSync(path.join(bin2, 'Microsoft.Build.Framework.dll'), 'stub');
    const ext = path.join(vs, 'Common7', 'Tools', 'vsdevcmd', 'ext');
    fs.mkdirSync(ext, { recursive: true });
    fs.writeFileSync(path.join(ext, 'sandbox-dotnet-sdk.bat'), '@echo off');
    const emptyRoot = t.dir('dotnet-none');
    const noBuild = { sourceStamp: 'x', compile: () => Promise.reject(new Error('nothing to build without an SDK')) };
    t.equal(
      await applyVsDotnet(vs, emptyRoot, t.dir('shims'), noBuild),
      'removed',
      'with no SDK left the manifest folder goes',
    );
    t.check(
      !fs.existsSync(path.join(bin2, 'SdkResolvers', RESOLVER_FOLDER)),
      'and nothing of ours stays in Visual Studio',
    );
    t.check(
      !fs.existsSync(path.join(ext, 'sandbox-dotnet-sdk.bat')),
      'the old vsdevcmd script of an earlier version is removed',
    );
    t.equal(await applyVsDotnet(vs, emptyRoot, t.dir('shims'), noBuild), 'none', 'a second run changes nothing');
  },
};
