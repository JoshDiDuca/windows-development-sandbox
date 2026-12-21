// pnpm's global rc: the sandbox's settings are added without touching what the user wrote.
import { mergeRc } from '../guest/toolchains/languages/pnpm-rc.js';
import type { Suite } from './support/suite.js';

const WANTED = '; sandbox\nstore-dir=C:\\nvm\\pnpm-store\nnode-linker=hoisted\npackage-import-method=copy\n';

export const pnpmRcSuite: Suite = {
  name: 'pnpm-rc',
  title: 'pnpm global rc merge',
  run: async (t) => {
    t.section('merge');
    t.equal(mergeRc('', WANTED), WANTED, 'an empty file gets every line');
    t.equal(mergeRc(WANTED, WANTED), null, 'nothing is written when every key is there');
    const mine = 'Store-Dir = D:\\mine\n# note\nregistry=https://r.example/';
    const merged = mergeRc(mine, WANTED) ?? '';
    t.includes(merged, 'Store-Dir = D:\\mine\n', "the user's store-dir stays");
    t.excludes(merged, 'pnpm-store', 'the sandbox store line is not added beside it');
    t.includes(
      merged,
      'registry=https://r.example/\n; sandbox\nnode-linker=hoisted\n',
      'a last line without a newline is kept',
    );
    t.includes(merged, 'package-import-method=copy', 'missing keys are added');
    const yaml = mergeRc('storeDir: D:\\mine\n', '# c\nstoreDir: C:\\x\npackageImportMethod: copy\n') ?? '';
    t.equal(
      yaml,
      'storeDir: D:\\mine\n# c\npackageImportMethod: copy\n',
      'config.yaml: keys end at the colon, the user value stays',
    );
  },
};
