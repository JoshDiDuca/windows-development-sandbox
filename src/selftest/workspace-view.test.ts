// workspaceFilter: the sandbox works on a copy of the project without what git ignores, kept in step both ways.
import fs from 'node:fs';
import path from 'node:path';
import { IgnoreRules } from '../host/workspace-view/index.js';
import { trashStamp, TRASH_DAYS, WorkspaceView } from '../host/workspace-view/index.js';
import type { Suite } from './support/suite.js';

export const workspaceViewSuite: Suite = {
  name: 'workspace-view',
  title: 'git-ignored files kept out of the sandbox (filtered view, two-way sync)',
  run: async (t, f) => {
    t.section('a filtered launch');
    const project = t.dir('filtered-app');
    fs.mkdirSync(path.join(project, '.git'));
    const filtered = { ...f.baseConfig, workspaceFilter: { enabled: true, exclude: [], include: [] } };
    const gen = await f.launch({ cwd: project }, { config: filtered });
    const workspace = gen.mappings.find((m) => m.guest.toLowerCase().endsWith('\\filtered-app'));
    const git = gen.mappings.find((m) => m.guest.toLowerCase().endsWith('\\filtered-app.git'));
    t.check(
      Boolean(workspace) &&
        !workspace!.host.toLowerCase().startsWith(project.toLowerCase()) &&
        workspace!.host.includes('views') &&
        git?.host === path.join(project, '.git') &&
        !git.readOnly,
      "the sandbox maps the filtered view, not the project folder, and the project's .git beside it so git works",
    );
    const noGit = await f.launch(
      { cwd: project },
      {
        config: {
          ...filtered,
          provisioning: { ...filtered.provisioning, git: { ...filtered.provisioning.git, access: 'none' } },
        },
      },
    );
    t.check(
      !noGit.mappings.some((m) => m.guest.toLowerCase().endsWith('.git')),
      'with git access "none" no .git is mapped at all',
    );

    t.section('which files git ignores');
    const rulesRoot = t.at('rules');
    t.write(path.join(rulesRoot, '.gitignore'), 'node_modules/\n*.log\n!keep.log\n.env*\n!.env.example\ndist\n');
    t.write(path.join(rulesRoot, 'sub', '.gitignore'), 'secret.txt\n!*.log\n');
    t.write(path.join(rulesRoot, '.git', 'info', 'exclude'), 'local-notes.md\n');
    const rules = new IgnoreRules(rulesRoot, ['*.pem'], ['dist/keep-me.js']);
    const verdicts = Object.fromEntries(
      [
        'src/a.ts',
        'node_modules/x/index.js',
        'a.log',
        'keep.log',
        '.env',
        '.env.local',
        '.env.example',
        'dist/out.js',
        'sub/secret.txt',
        'sub/b.log',
        'local-notes.md',
        'key.pem',
        'dist/keep-me.js',
        '.git/config',
      ].map((p) => [p, rules.isIgnored(p)]),
    );
    t.equal(
      verdicts,
      {
        'src/a.ts': false,
        'node_modules/x/index.js': true,
        'a.log': true,
        'keep.log': false,
        '.env': true,
        '.env.local': true,
        '.env.example': false,
        'dist/out.js': true,
        'sub/secret.txt': true,
        'sub/b.log': false,
        'local-notes.md': true,
        'key.pem': true,
        'dist/keep-me.js': false,
        '.git/config': true,
      },
      'rules: nested .gitignore files, ! exceptions, .git/info/exclude, your own exclude and include patterns',
    );

    t.section('the view');
    const host = t.at('project');
    t.write(path.join(host, '.gitignore'), 'node_modules/\n.env\ndist/\n');
    t.write(path.join(host, 'src', 'main.ts'), 'console.log(1);\n');
    t.write(path.join(host, 'README.md'), '# hi\n');
    t.write(path.join(host, '.env'), 'API_KEY=secret\n');
    t.write(path.join(host, 'node_modules', 'pkg', 'index.js'), 'host build');
    fs.mkdirSync(path.join(host, '.git'), { recursive: true });
    const paths = WorkspaceView.pathsFor(t.at('storage'), host);
    const view = new WorkspaceView({ ...paths, guestGitDir: 'C:\\Workspace\\project.git' });
    view.prepare();
    const inView = (rel: string): boolean => fs.existsSync(path.join(paths.view, ...rel.split('/')));
    t.check(
      inView('src/main.ts') &&
        inView('README.md') &&
        inView('.gitignore') &&
        !inView('.env') &&
        !inView('node_modules'),
      'view: what git tracks is there, ignored files (.env, node_modules) are not',
    );
    t.check(
      fs.readFileSync(path.join(paths.view, '.git'), 'utf8') === 'gitdir: C:/Workspace/project.git\n' &&
        !paths.view.toLowerCase().startsWith(host.toLowerCase()),
      "view: lives outside the project; its .git points at the project's real .git (mapped separately)",
    );

    t.section('both ways');
    t.write(path.join(host, 'src', 'main.ts'), 'console.log(2);\n');
    t.touch(path.join(host, 'src', 'main.ts'), 5);
    view.syncChanged(['src/main.ts']);
    const editArrived = fs.readFileSync(path.join(paths.view, 'src', 'main.ts'), 'utf8') === 'console.log(2);\n';
    t.write(path.join(paths.view, 'src', 'new.ts'), 'export {};\n');
    t.write(path.join(paths.view, 'node_modules', 'pkg', 'index.js'), 'sandbox build');
    t.write(path.join(paths.view, 'dist', 'bundle.js'), 'built');
    view.syncAll();
    t.check(
      editArrived &&
        fs.existsSync(path.join(host, 'src', 'new.ts')) &&
        fs.readFileSync(path.join(host, 'node_modules', 'pkg', 'index.js'), 'utf8') === 'host build' &&
        !fs.existsSync(path.join(host, 'dist')),
      "your edit reaches the sandbox; a file the agent creates reaches your project; the sandbox's own node_modules never overwrite yours and its build output stays in the sandbox",
    );
    fs.rmSync(path.join(paths.view, 'README.md'));
    view.syncAll();
    const deletedHere = !fs.existsSync(path.join(host, 'README.md'));
    fs.rmSync(path.join(host, 'src', 'new.ts'));
    view.syncAll();
    t.check(deletedHere && !inView('src/new.ts'), 'a deletion on either side is repeated on the other');

    t.section('conflicts and changing rules');
    t.write(path.join(host, 'src', 'main.ts'), 'yours\n');
    t.touch(path.join(host, 'src', 'main.ts'), 20);
    t.write(path.join(paths.view, 'src', 'main.ts'), 'sandbox\n');
    t.touch(path.join(paths.view, 'src', 'main.ts'), 30);
    const stats = view.syncAll();
    const conflicts = fs.readdirSync(path.join(host, 'src')).filter((n) => n.includes('.sandbox-conflict-'));
    t.check(
      stats.conflicts === 1 &&
        fs.readFileSync(path.join(host, 'src', 'main.ts'), 'utf8') === 'yours\n' &&
        conflicts.length === 1 &&
        fs.readFileSync(path.join(host, 'src', conflicts[0]), 'utf8') === 'sandbox\n' &&
        fs.readFileSync(path.join(paths.view, 'src', 'main.ts'), 'utf8') === 'yours\n',
      "changed on both sides: yours stays (and the sandbox sees it), the sandbox's version is kept next to it",
    );
    t.write(path.join(host, '.gitignore'), 'node_modules/\ndist/\n');
    view.syncChanged(['.gitignore']);
    const comesIn = inView('.env');
    t.equal(
      [comesIn, view.syncAll()],
      [true, { toView: 0, toHost: 0, deleted: 0, conflicts: 0, skipped: 0, held: 0 }],
      'a file no longer ignored comes in when .gitignore changes; a pass with nothing changed copies nothing',
    );
    t.check(
      view.syncChanged(['../outside.txt', 'C:/Windows/x', '']).toHost === 0,
      'paths from outside the project are ignored',
    );

    t.section('the sandbox cannot change the rules or delete without limit');
    t.write(path.join(paths.view, '.gitignore'), '# emptied by the sandbox\n');
    t.write(path.join(paths.view, 'sub', '.gitignore'), '!*\n');
    view.syncAll();
    t.check(
      fs.readFileSync(path.join(host, '.gitignore'), 'utf8') === 'node_modules/\ndist/\n' &&
        !fs.existsSync(path.join(host, 'sub', '.gitignore')) &&
        fs.readFileSync(path.join(paths.view, '.gitignore'), 'utf8') === 'node_modules/\ndist/\n',
      "a .gitignore the sandbox edits or adds never reaches your project; yours replaces the sandbox's",
    );
    t.write(path.join(host, 'secret.key'), 'k');
    t.write(path.join(host, '.gitignore'), 'node_modules/\ndist/\nsecret.key\n');
    t.touch(path.join(host, '.gitignore'), 40);
    view.syncAll();
    t.check(
      !inView('secret.key') && fs.existsSync(path.join(host, 'secret.key')),
      'your rules still decide what is hidden',
    );
    const oldTrash = path.join(paths.view + '.trash', trashStamp(new Date(Date.now() - (TRASH_DAYS + 1) * 86400000)));
    t.write(path.join(oldTrash, 'old.txt'), 'old');
    t.write(path.join(host, 'gone.txt'), 'bye');
    view.syncAll();
    fs.rmSync(path.join(paths.view, 'gone.txt'));
    const one = view.syncAll();
    // By content, not by count: the folders are named by the second, so earlier steps may have made one of their own.
    const trash = paths.view + '.trash';
    const trashed =
      fs.existsSync(trash) && fs.readdirSync(trash).some((d) => fs.existsSync(path.join(trash, d, 'gone.txt')));
    t.check(
      !fs.existsSync(path.join(host, 'gone.txt')) && one.deleted === 1 && trashed,
      'a file the sandbox deletes is moved to the trash beside the view, not destroyed',
    );
    t.check(
      !fs.existsSync(oldTrash),
      'trash older than ' + TRASH_DAYS + ' days is removed, so it never grows without a limit',
    );
    for (let i = 0; i < 40; i++) t.write(path.join(host, 'many', 'f' + i + '.txt'), String(i));
    view.syncAll();
    fs.rmSync(path.join(paths.view, 'many'), { recursive: true, force: true });
    const mass = view.syncAll();
    t.check(
      mass.held === 40 && mass.deleted === 0 && fs.readdirSync(path.join(host, 'many')).length === 40,
      'a pass that would delete more than a quarter of the project (and 25 files) holds the deletions back',
    );

    t.section('live');
    const stop = view.watch(60000);
    t.write(path.join(host, 'live.txt'), 'from you');
    const arrived = await t.waitFor(() => inView('live.txt'), 10000);
    t.write(path.join(paths.view, 'live-back.txt'), 'from the sandbox');
    const back = await t.waitFor(() => fs.existsSync(path.join(host, 'live-back.txt')), 10000);
    stop();
    t.check(Boolean(arrived) && Boolean(back), 'changes on either side arrive within a second or two while it watches');
  },
};
