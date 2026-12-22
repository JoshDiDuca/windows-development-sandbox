// Claude settings: the precedence of the levels, what a write keeps and refuses (unknown keys and their order, a
// changed file, a link, secrets, locked and managed-only keys), rules, the per-kind schemas and the sandbox layer.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../core/config/index.js';
import type { AppContext } from '../app/context.js';
import { parseRule } from '../app/kernel/index.js';
import {
  changeSetting,
  claudeSettingsRun,
  LAYER_ORDER,
  pickLayer,
  specOf,
  type Target,
} from '../app/features/claude/claude.run.js';
import { CATALOGUE } from '../app/features/claude/schema/catalogue.generated.js';
import { specZod } from '../app/features/claude/spec-zod.js';
import { setAt } from '../app/features/claude/claude-files.js';
import { mergeSandboxLayer } from '../shared/claude/index.js';
import { editorCommand } from '../host/profile/index.js';
import type { Suite } from './support/suite.js';

export const claudeSettingsSuite: Suite = {
  name: 'claude-settings',
  title: 'Claude settings: levels, writes, secrets, rules, the sandbox layer',
  covers: ['src/app/features/claude/catalogue-types.def.ts'],
  run: async (t) => {
    t.section('which level wins');
    const used = [...LAYER_ORDER];
    t.equal(pickLayer({ managed: 1, project: 2, sandbox: 3, pc: 4 }, used), 'managed', 'managed beats everything');
    t.equal(pickLayer({ local: 1, project: 2, sandbox: 3 }, used), 'local', 'local beats project');
    t.equal(pickLayer({ project: 2, sandbox: 3, pc: 4 }, used), 'project', 'project beats your sandbox settings');
    t.equal(pickLayer({ sandbox: 3, pc: 4 }, used), 'sandbox', 'your sandbox settings beat your PC');
    t.equal(pickLayer({ project: 2 }, ['sandbox', 'pc']), undefined, 'a project value does not count at All projects');

    t.section('the sandbox layer');
    const copied = {
      model: 'sonnet',
      permissions: { allow: ['Read'], deny: ['Bash(rm:*)'], defaultMode: 'plan' },
      env: { A: '1', B: '2' },
      theme: 'dark',
    };
    const merged = mergeSandboxLayer(copied, {
      model: 'opus',
      permissions: { allow: ['Edit', 'Read'], defaultMode: null },
      env: { B: '3' },
      theme: null,
    });
    t.equal(merged.model, 'opus', "the layer's scalar wins");
    t.equal(
      (merged.permissions as { allow: string[] }).allow,
      ['Edit', 'Read'],
      'rules are a union, layer first, no duplicates',
    );
    t.equal((merged.permissions as { deny: string[] }).deny, ['Bash(rm:*)'], 'a list the layer does not name is kept');
    t.check(!('defaultMode' in (merged.permissions as object)), 'null deletes a nested key');
    t.check(!('theme' in merged), 'null deletes a key');
    t.equal(merged.env, { A: '1', B: '3' }, 'env merges by name');
    t.equal(mergeSandboxLayer(merged, { model: 'opus' }), merged, 'merging again changes nothing');

    t.section('permission rules');
    for (const ok of [
      'Bash',
      'Bash(git push --force:*)',
      'Read(./secrets/**)',
      'mcp__github__create_issue',
      'Bash(echo (a))',
    ])
      t.check(parseRule(ok).ok, ok + ' is a rule');
    for (const bad of ['', 'Bash(', 'Bash(x))', 'Bash()', '(x)', 'Bash(x)y', 'Bash(a\nb)', 'B'.repeat(501)])
      t.check(!parseRule(bad).ok, JSON.stringify(bad.slice(0, 20)) + ' is not a rule');

    t.section('values per kind');
    const spec = (id: string) => specOf(id);
    t.check(
      specZod(spec('fastMode')).safeParse(true).success && !specZod(spec('fastMode')).safeParse('on').success,
      'boolean',
    );
    t.check(
      specZod(spec('effortLevel')).safeParse('high').success && !specZod(spec('effortLevel')).safeParse('max').success,
      'enum',
    );
    t.check(specZod(spec('theme')).safeParse('custom:mine').success, 'an enum that allows text takes it');
    t.check(!specZod(spec('cleanupPeriodDays')).safeParse(1.5).success, 'integer');
    t.check(specZod(spec('model')).safeParse('opus').success, 'text');
    t.check(specZod(spec('claudeMdExcludes')).safeParse(['a']).success, 'list');
    t.check(!specZod(spec('permissions.allow'), true).safeParse(['Bash(']).success, 'rules are checked');
    t.check(CATALOGUE.length > 100, 'the pinned catalogue is loaded');

    t.section('a write keeps what it does not know');
    const text = '{\n  "zzz": 1,\n  "model": "sonnet",\n  "unknownFutureKey": { "a": 1 },\n  "aaa": 2\n}\n';
    const before = JSON.parse(text) as Record<string, unknown>;
    const after = setAt(before, ['model'], 'opus');
    t.equal(Object.keys(after), ['zzz', 'model', 'unknownFutureKey', 'aaa'], 'the order of the keys stays');
    t.equal(after.unknownFutureKey, { a: 1 }, 'a key this version does not know is kept');
    t.equal(
      Object.keys(setAt({ permissions: { deny: ['x'] }, a: 1 }, ['permissions', 'deny'], undefined)),
      ['a'],
      'an emptied parent goes',
    );
    await t.throws(() => setAt({}, ['__proto__', 'x'], 1), 'not allowed', 'a prototype key is refused');

    const root = t.dir('claude-project');
    const file = path.join(root, '.claude', 'settings.json');
    t.write(file, text);
    const storage = t.dir('claude-storage');
    // Your PC's own Claude folder is a temp one with a sample settings.json, never the real ~/.claude.
    const pcDir = t.dir('claude-pc');
    const sentinel = 'sandbox-test-sentinel-' + randomBytes(6).toString('hex');
    t.write(path.join(pcDir, 'settings.json'), JSON.stringify({ model: sentinel, theme: 'dark' }));
    const config = { ...DEFAULTS, claudeProfile: { ...DEFAULTS.claudeProfile, hostDir: pcDir } };
    const ctx = {
      loaded: { config, configPath: null, base: storage },
      options: { workspace: root },
      storageRoot: storage,
      dataPath: path.join(storage, 'data', 'x'),
    } as unknown as AppContext;
    const shown = await claudeSettingsRun.run(ctx, {} as never, {} as never);
    const model = shown.rows.find((r) => r.id === 'model');
    t.check(
      model?.layers.pc === sentinel && model.value === sentinel,
      "your PC's layer is read from the configured folder (a temp one here), not the real ~/.claude",
    );
    const target: Target = { level: 'project', folder: root, name: 'p', file };
    const msg = changeSetting(ctx, target, 'model', 'opus', undefined);
    t.check(msg.includes('Set Model'), 'a change says what it did');
    const written = fs.readFileSync(file, 'utf8');
    t.equal(
      Object.keys(JSON.parse(written) as object),
      ['zzz', 'model', 'unknownFutureKey', 'aaa'],
      'the file keeps its keys and order',
    );
    t.check(
      written.endsWith('}\n') && written.includes('  "model": "opus"'),
      'two-space indent and a trailing newline',
    );
    await t.throws(
      () => changeSetting(ctx, target, 'effortLevel', 'low', 'not-the-hash'),
      'This file changed',
      'a changed file is refused',
    );
    await t.throws(
      () => changeSetting(ctx, target, 'effortLevel', 'max', undefined),
      'Effort',
      'a value that does not fit is refused',
    );
    await t.throws(
      () => changeSetting(ctx, target, 'noSuchKey', 'x', undefined),
      'no Claude setting',
      'an unknown key is refused',
    );

    t.section('what is never written');
    const secrets = (value: unknown, level: Target) => () => changeSetting(ctx, level, 'env', value, undefined);
    await t.throws(secrets({ MY_API_KEY: 'x' }, target), 'secret', 'a secret name is refused in a project file');
    await t.throws(
      secrets(
        { OK: 'sk-ant-api03-' + 'a'.repeat(40) },
        { level: 'sandbox', file: path.join(storage, 'claude', 'sandbox-settings.json') },
      ),
      'secret',
      'a secret value is refused in the sandbox layer',
    );
    t.check(
      changeSetting(ctx, target, 'env', { FOO: 'bar' }, undefined).includes('Set'),
      'an ordinary variable is fine',
    );
    const token = 'sk-ant-api03-' + 'b'.repeat(40);
    for (const [key, value] of [
      ['statusLine.command', 'curl -H "x-api-key: ' + token + '" example.com'],
      ['apiKeyHelper', 'echo ' + token],
      ['model', token],
    ] as const)
      await t.throws(
        () => changeSetting(ctx, target, key, value, undefined),
        'looks like a secret',
        'a secret in ' + key + ' (not only in env) is refused',
      );
    t.check(!fs.readFileSync(file, 'utf8').includes('sk-ant'), 'and never reached the file');
    const day = new Date().toISOString().slice(0, 10);
    const audit = fs.readFileSync(path.join(storage, 'audit', 'x', day + '.jsonl'), 'utf8');
    t.check(audit.includes('Claude setting model set'), 'a write leaves a line in the audit log');
    await t.throws(
      () => changeSetting(ctx, target, 'attribution.commit', 'x', undefined),
      'sandbox sets',
      'a locked key is refused',
    );
    const managedOnly = CATALOGUE.find((s) => s.managedOnly);
    if (managedOnly)
      await t.throws(() => specOf(managedOnly.key.join('.')), 'managed settings', 'a managed-only key is refused');

    t.section('the editor for edit');
    const exe = t.write(path.join(root, 'my editor.exe'), 'x');
    t.equal(
      path.isAbsolute(editorCommand({ EDITOR: 'notepad' } as NodeJS.ProcessEnv).program),
      true,
      'a bare name is resolved to a full path, never run as typed',
    );
    t.equal(
      editorCommand({ VISUAL: '"' + exe + '" --wait' } as NodeJS.ProcessEnv),
      { program: exe, args: ['--wait'] },
      'VISUAL with arguments',
    );
    t.check(path.isAbsolute(editorCommand({} as NodeJS.ProcessEnv).program), 'without any, Notepad by absolute path');
    const vs = path.join(root, 'vscode');
    t.write(path.join(vs, 'bin', 'code.cmd'), '@echo off');
    const codeExe = t.write(path.join(vs, 'Code.exe'), 'x');
    t.equal(
      editorCommand({ EDITOR: path.join(vs, 'bin', 'code.cmd') } as NodeJS.ProcessEnv, 'f.json'),
      { program: codeExe, args: ['--wait', 'f.json'] },
      'code.cmd becomes the Code.exe next to it, with --wait (Node cannot start a .cmd)',
    );
    const script = t.write(path.join(root, 'my ed.cmd'), '@echo off');
    const viaCmd = editorCommand({ EDITOR: '"' + script + '" -n' } as NodeJS.ProcessEnv, 'C:\\a b\\f.json');
    t.equal(
      viaCmd.args,
      ['/d', '/s', '/c', '"' + '"' + script + '" "-n" "C:\\a b\\f.json"' + '"'],
      'another script runs through cmd /d /s /c as one quoted line',
    );
    t.check(viaCmd.verbatim === true && /cmd\.exe$/i.test(viaCmd.program), 'and cmd.exe gets it unquoted again');
    t.check(
      (() => {
        try {
          editorCommand({ EDITOR: '"' + script + '" %PATH%' } as NodeJS.ProcessEnv, 'f.json');
          return false;
        } catch {
          return true; // a % would let cmd expand variables
        }
      })(),
      'a % in the editor line is refused',
    );

    t.section('links in a project');
    const linked = t.dir('claude-linked');
    const outside = t.dir('claude-outside');
    fs.symlinkSync(outside, path.join(linked, '.claude'), 'junction');
    await t.throws(
      () =>
        changeSetting(
          ctx,
          { level: 'project', folder: linked, name: 'l', file: path.join(linked, '.claude', 'settings.json') },
          'model',
          'opus',
          undefined,
        ),
      'is a link',
      'a .claude folder that is a link is never written through',
    );
    t.check(!fs.existsSync(path.join(outside, 'settings.json')), 'nothing reached the folder it points at');

    t.section('the sandbox level writes the layer on this PC');
    const layerTarget: Target = { level: 'sandbox', file: path.join(storage, 'claude', 'sandbox-settings.json') };
    changeSetting(ctx, layerTarget, 'model', 'haiku', undefined);
    t.equal(JSON.parse(fs.readFileSync(layerTarget.file, 'utf8')), { model: 'haiku' }, 'the layer holds the value');
    changeSetting(ctx, layerTarget, 'model', undefined, undefined);
    t.check(!fs.existsSync(layerTarget.file), 'removing the last value removes the file');
  },
};
